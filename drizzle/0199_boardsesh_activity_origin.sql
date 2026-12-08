-- Carry the recorded BoardSesh session reference on its existing mirrored tick activity.
UPDATE fitness.activity AS observation
SET
  raw = COALESCE(observation.raw, '{}'::jsonb)
  || JSONB_BUILD_OBJECT('sourceSessionId', TRIM(entry.raw ->> 'sessionId'))
FROM fitness.climbing_log_entry AS entry
WHERE
  observation.provider_id = 'boardsesh'
  AND observation.provider_type = 'climbing_log'
  AND observation.deleted_at IS NULL
  AND observation.provider_absent_at IS NULL
  AND (observation.raw IS NULL OR JSONB_TYPEOF(observation.raw) = 'object')
  AND entry.user_id = observation.user_id
  AND entry.provider_id = observation.provider_id
  AND entry.activity_id = observation.id
  AND entry.external_id = observation.external_id
  AND entry.provider_absent_at IS NULL
  AND JSONB_TYPEOF(entry.raw -> 'sessionId') = 'string'
  AND NULLIF(TRIM(entry.raw ->> 'sessionId'), '') IS NOT NULL
  AND observation.raw ->> 'sourceSessionId' IS DISTINCT FROM TRIM(entry.raw ->> 'sessionId');
--> statement-breakpoint
-- Recording provenance and initiating-app assumptions; no metric priorities.
CREATE OR REPLACE FUNCTION fitness.resolve_activity_origin(input_members jsonb)
RETURNS TABLE (
  primary_activity_id uuid,
  primary_provider_id text,
  primary_source_name text,
  origin_candidate_member_ids uuid[],
  origin_evidence jsonb
)
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
WITH RECURSIVE labels AS (
  SELECT
    (member ->> 'id')::uuid AS member_id,
    member ->> 'providerId' AS provider_id,
    member ->> 'externalId' AS external_id,
    copy.provider_id AS copy_provider,
    copy.external_id AS copy_external_id,
    member ->> 'sourceName' AS source_name,
    LOWER(TRIM(COALESCE(member ->> 'sourceName', ''))) AS source_label,
    LOWER(TRIM(COALESCE(member -> 'raw' ->> 'sourceBundle', ''))) AS source_bundle,
    LOWER(TRIM(COALESCE(member -> 'raw' ->> 'device_name', ''))) AS raw_device_label,
    LOWER(TRIM(COALESCE(member -> 'raw' ->> 'platform', ''))) AS platform_label,
    LOWER(TRIM(COALESCE(member -> 'raw' ->> 'deviceType', ''))) AS device_type_label,
    CASE WHEN JSONB_TYPEOF(member #> '{raw,sourceSessionId}') = 'string'
      THEN NULLIF(TRIM(member #>> '{raw,sourceSessionId}'), '') END AS source_session_id,
    CASE WHEN JSONB_TYPEOF(member #> '{raw,metadata,BoardseshSessionId}') = 'string'
      THEN NULLIF(TRIM(member #>> '{raw,metadata,BoardseshSessionId}'), '') END AS exported_boardsesh_session_id
  FROM JSONB_ARRAY_ELEMENTS(input_members) AS member
  LEFT JOIN LATERAL fitness.activity_copy_identity(
    member ->> 'providerId', member ->> 'externalId', member -> 'raw'
  ) AS copy ON true
), hints AS (
  SELECT *,
    provider_id = 'apple_health'
      AND REPLACE(source_label, CHR(160), ' ') ~ '(^|[[:space:]])apple[[:space:]]+watch[[:space:]]*$'
      AS is_watch_recording,
    provider_id = 'peloton' AND platform_label = 'home_bike'
      AND device_type_label IN ('bike', 'home_bike_plus') AS is_native_peloton_recording,
    CASE
      WHEN provider_id = 'apple_health' THEN
        CASE source_label
          WHEN 'strava' THEN 'strava'
          WHEN 'garmin' THEN 'garmin'
          WHEN 'garmin connect' THEN 'garmin'
          WHEN 'wahoo' THEN 'wahoo'
          WHEN 'zwift' THEN 'zwift'
          WHEN 'peloton' THEN 'peloton'
          WHEN 'trainerroad' THEN 'trainerroad'
          WHEN 'whoop' THEN 'whoop'
          WHEN 'strong' THEN 'strong-csv'
          WHEN 'hang ten' THEN 'hang-ten'
          WHEN 'hang ten training' THEN 'hang-ten'
          ELSE NULL
        END
      WHEN provider_id = 'strava' AND source_label ~ '^garmin edge( |$)' THEN 'garmin'
      WHEN provider_id = 'strava' AND source_label ~ '^wahoo elemnt( |$)' THEN 'wahoo'
      WHEN provider_id = 'strava' AND source_label = 'peloton bike' THEN 'peloton'
      ELSE NULL
    END AS label_provider,
    CASE
      WHEN provider_id = 'apple_health' AND source_bundle = 'com.strava.strava' THEN 'strava'
      WHEN provider_id = 'apple_health' AND source_bundle = 'com.boardsesh.app'
        AND exported_boardsesh_session_id IS NOT NULL THEN 'boardsesh'
    END AS bundle_provider,
    CASE
      WHEN provider_id = 'strava' AND raw_device_label ~ '^garmin edge( |$)' THEN 'garmin'
      WHEN provider_id = 'strava' AND raw_device_label ~ '^wahoo elemnt( |$)' THEN 'wahoo'
      WHEN provider_id = 'strava' AND raw_device_label = 'peloton bike' THEN 'peloton'
    END AS device_provider
  FROM labels
), members AS (
  SELECT *,
    COALESCE(copy_provider, bundle_provider, label_provider, device_provider) AS upstream_provider,
    (SELECT COUNT(DISTINCT hint) > 1 FROM UNNEST(ARRAY[copy_provider, label_provider, bundle_provider, device_provider]) AS hint)
      OR (is_watch_recording AND bundle_provider IS NOT NULL)
      OR (provider_id = 'strava' AND source_label <> '' AND raw_device_label <> '' AND source_label <> raw_device_label) AS conflicting,
    CASE WHEN copy_provider IS NOT NULL THEN 'external_id'
      WHEN bundle_provider IS NOT NULL THEN 'raw.sourceBundle'
      WHEN label_provider IS NOT NULL THEN 'source_name' ELSE 'raw.device_name' END AS evidence_field,
    CASE WHEN copy_provider IS NOT NULL THEN copy_external_id
      WHEN bundle_provider IS NOT NULL THEN source_bundle
      WHEN label_provider IS NOT NULL THEN source_label ELSE raw_device_label END AS evidence_value
  FROM hints
), matches AS (
  SELECT upstream.member_id AS upstream_id, downstream.member_id AS downstream_id,
    downstream.evidence_field, downstream.evidence_value,
    COUNT(*) OVER (PARTITION BY downstream.member_id) AS match_count
  FROM members AS downstream
  INNER JOIN members AS upstream
    ON upstream.provider_id = downstream.upstream_provider AND upstream.member_id <> downstream.member_id
  WHERE NOT downstream.conflicting
    AND downstream.upstream_provider <> 'boardsesh'
    AND (downstream.copy_provider IS NULL
      OR LOWER(REPLACE(upstream.external_id, '-', '')) = downstream.copy_external_id)
    AND (downstream.provider_id <> 'strava' OR upstream.source_label = ''
      OR upstream.source_label = COALESCE(NULLIF(downstream.source_label, ''), downstream.raw_device_label))
), boardsesh_sessions AS (
  SELECT DISTINCT ON (source_session_id) source_session_id, member_id
  FROM members
  WHERE provider_id = 'boardsesh' AND source_session_id IS NOT NULL
  ORDER BY source_session_id, member_id
), boardsesh_matches AS (
  SELECT upstream.member_id AS upstream_id, downstream.member_id AS downstream_id,
    'raw.metadata.BoardseshSessionId' AS evidence_field, upstream.source_session_id AS evidence_value
  FROM members AS downstream
  INNER JOIN boardsesh_sessions AS upstream ON upstream.source_session_id = downstream.exported_boardsesh_session_id
  WHERE downstream.upstream_provider = 'boardsesh' AND NOT downstream.conflicting
), edges AS (
  SELECT upstream_id, downstream_id, evidence_field, evidence_value FROM matches WHERE match_count = 1
  UNION ALL
  SELECT upstream_id, downstream_id, evidence_field, evidence_value FROM boardsesh_matches
), reachability(upstream_id, downstream_id) AS (
  SELECT upstream_id, downstream_id FROM edges
  UNION
  SELECT reached.upstream_id, edge.downstream_id
  FROM reachability AS reached INNER JOIN edges AS edge ON reached.downstream_id = edge.upstream_id
), roots AS (
  SELECT member.member_id
  FROM members AS member
  WHERE NOT EXISTS (
    SELECT 1 FROM members AS other
    WHERE other.member_id <> member.member_id
      AND NOT EXISTS (SELECT 1 FROM reachability AS reached
        WHERE reached.upstream_id = member.member_id AND reached.downstream_id = other.member_id)
  )
), initiating_origins AS (
  -- A matched BoardSesh session supplies one initiator alongside existing recording-app candidates.
  SELECT member_id FROM members
  WHERE provider_id IN ('strong-csv', 'kaya', 'kaya-export')
    OR is_watch_recording
    OR is_native_peloton_recording
    OR (provider_id = 'apple_health' AND source_label IN ('hang ten', 'hang ten training'))
    OR (provider_id = 'apple_health' AND source_label = 'strong'
      AND NOT EXISTS (SELECT 1 FROM members WHERE provider_id = 'strong-csv'))
  UNION
  SELECT upstream_id FROM boardsesh_matches
), decision AS (
  SELECT CASE
    WHEN (SELECT COUNT(*) FROM initiating_origins) = 1
      AND NOT EXISTS (SELECT 1 FROM members WHERE conflicting)
      AND NOT EXISTS (SELECT 1 FROM reachability WHERE upstream_id = downstream_id)
      THEN (SELECT member_id FROM initiating_origins)
    WHEN (SELECT COUNT(*) FROM initiating_origins) > 1 THEN NULL
    WHEN (SELECT COUNT(*) FROM members) = 1 OR (COUNT(*) = 1
    AND NOT EXISTS (SELECT 1 FROM members WHERE conflicting)
    AND NOT EXISTS (SELECT 1 FROM reachability WHERE upstream_id = downstream_id))
    THEN (ARRAY_AGG(member_id))[1] ELSE NULL END AS selected_id
  FROM roots
)
SELECT
  decision.selected_id,
  selected.provider_id,
  selected.source_name,
  CASE WHEN decision.selected_id IS NOT NULL THEN ARRAY[decision.selected_id]
    ELSE COALESCE((SELECT ARRAY_AGG(member_id ORDER BY member_id) FROM members), ARRAY[]::uuid[]) END,
  COALESCE((SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
    'upstreamMemberActivityId', upstream_id, 'downstreamMemberActivityId', downstream_id,
    'field', evidence_field, 'value', evidence_value) ORDER BY upstream_id, downstream_id, evidence_field, evidence_value)
    FROM edges), '[]'::jsonb)
FROM decision LEFT JOIN members AS selected ON selected.member_id = decision.selected_id;
$$;
--> statement-breakpoint
CREATE OR REPLACE VIEW fitness.v_activity AS
SELECT
  m.id,
  m.provider_id,
  m.user_id,
  origin.primary_activity_id,
  m.canonical_type,
  m.provider_type,
  m.modality,
  m.started_at,
  m.ended_at,
  m.source_name,
  CASE
    WHEN origin.primary_activity_id IS NULL THEN m.name
    WHEN NULLIF(TRIM(primary_activity.name), '') IS NULL THEN NULL
    ELSE primary_activity.name
  END AS name,
  m.notes,
  m.timezone,
  m.raw,
  m.source_providers,
  m.source_external_ids,
  m.member_activity_ids,
  m.absent_source_external_ids,
  m.start_utc_offset_minutes,
  m.end_utc_offset_minutes,
  COALESCE(m.local_time_source, 'unknown') AS local_time_source,
  m.perceived_exertion,
  m.canonical_id AS representative_activity_id,
  origin.primary_provider_id,
  origin.primary_source_name,
  origin.origin_candidate_member_ids,
  origin.origin_evidence,
  primary_activity.canonical_type::text AS primary_canonical_type
FROM fitness.v_activity_group AS m
-- Build provenance only after the requested canonical groups have been selected.
CROSS JOIN
  LATERAL (
    SELECT
      JSONB_AGG(JSONB_BUILD_OBJECT(
        'id', r.id, 'providerId', r.provider_id, 'externalId', r.external_id,
        'sourceName', r.source_name,
        'raw', JSONB_BUILD_OBJECT(
          'sourceBundle', r.raw -> 'sourceBundle',
          'device_name', r.raw -> 'device_name',
          'platform', r.raw -> 'platform',
          'deviceType', r.raw -> 'deviceType',
          'sourceSessionId', r.raw -> 'sourceSessionId',
          'metadata', JSONB_BUILD_OBJECT('BoardseshSessionId', r.raw #> '{metadata,BoardseshSessionId}')
        )
      ) ORDER BY r.id) AS members
    FROM fitness.activity AS r
    WHERE
      r.id = ANY(m.member_activity_ids) AND r.user_id = m.user_id
      AND r.provider_absent_at IS NULL AND r.deleted_at IS NULL
  ) AS origin_group
CROSS JOIN LATERAL fitness.resolve_activity_origin(origin_group.members) AS origin
LEFT JOIN fitness.activity AS primary_activity
  ON origin.primary_activity_id = primary_activity.id AND m.user_id = primary_activity.user_id
ORDER BY m.started_at DESC;
