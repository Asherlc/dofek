import { standardViewHeader } from "./clickhouse-sql-helpers.ts";

export function buildActivityOriginViewSql(
  legacyFields: string,
  primaryTitles = false,
  materializedClassification?: boolean,
): string {
  const header = standardViewHeader("analytics.v_activity");
  const matchingMembers =
    "arraySort(legacy.member_activity_ids) = arraySort(origins.member_activity_ids)";
  const resolved = `origins.primary_activity_id IS NOT NULL AND origins.primary_provider_id IS NOT NULL AND ${matchingMembers}`;
  // With materialized classification, tombstones (is_deleted = 1) stay in the
  // join so a matched deleted group is suppressed even when raw CDC still
  // exposes its members. A LEFT JOIN miss is a pending compatibility row:
  // analytics has not published classification yet, so canonical_type/modality
  // are NULL until the next dbt refresh. The dbt catalog INNER JOIN remains
  // authoritative for existence; this view only bridges legacy consumers.
  return `${header}
WITH legacy_fields AS (${legacyFields}),
materialized_origins AS (
  SELECT activity_id, user_id, primary_activity_id, primary_provider_id, primary_source_name,
    origin_candidate_member_ids, origin_evidence, member_activity_ids${primaryTitles ? ", name, primary_canonical_type" : ""}${materializedClassification ? ", toNullable(canonical_type) AS canonical_type, modality, is_deleted" : ""}
  FROM analytics.deduped_activities FINAL${materializedClassification ? "" : " WHERE is_deleted = 0"}
)
SELECT
  legacy.id,
  if(${resolved},
    origins.primary_activity_id, NULL) AS primary_activity_id,
  legacy.primary_activity_id AS representative_activity_id,
  if(${resolved}, origins.primary_provider_id, NULL) AS primary_provider_id,
  if(${resolved}, origins.primary_source_name, NULL) AS primary_source_name,
  if(${resolved}, [assumeNotNull(origins.primary_activity_id)], legacy.member_activity_ids) AS origin_candidate_member_ids,
  if(${matchingMembers}, coalesce(origins.origin_evidence, CAST([], 'Array(Map(String, String))')),
    CAST([], 'Array(Map(String, String))')) AS origin_evidence,
  legacy.provider_id, legacy.user_id, ${materializedClassification ? "origins.canonical_type AS canonical_type" : "legacy.canonical_type"}, legacy.provider_type, ${materializedClassification ? "origins.modality AS modality" : "legacy.modality"},
  legacy.started_at, legacy.ended_at, legacy.source_name,
  ${primaryTitles ? `if(${resolved}, origins.name, legacy.name) AS name` : "legacy.name"}, legacy.notes,
  legacy.timezone, legacy.start_utc_offset_minutes, legacy.end_utc_offset_minutes,
  legacy.local_time_source, legacy.raw, legacy.source_providers, legacy.source_external_ids,
  legacy.absent_source_external_ids, legacy.member_activity_ids${primaryTitles ? `,\n  if(${resolved}, origins.primary_canonical_type, NULL) AS primary_canonical_type` : ""}
FROM legacy_fields AS legacy
LEFT JOIN materialized_origins AS origins ON origins.activity_id = legacy.id AND origins.user_id = legacy.user_id${materializedClassification ? "\nWHERE coalesce(origins.is_deleted, 0) = 0" : ""}`;
}
