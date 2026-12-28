-- Canonical definitions of activity groups and their recording provenance.
-- This file is the source definition for fresh databases, local test schemas,
-- and future forward migrations that need to update the deployed view.
--
-- To change v_activity: edit THIS file and add a forward migration when the
-- deployed view definition must change.
-- Git merge conflicts here force developers to reconcile concurrent changes.

-- Include whole groups if a live member could supply the calendar start.
-- The caller checks exact local dates and access limits after grouping.
CREATE OR REPLACE FUNCTION fitness.activity_groups_in_window(
  p_user_id uuid,
  p_start_date date,
  p_end_date_exclusive date
)
RETURNS TABLE (
  id uuid,
  canonical_id uuid,
  provider_id text,
  user_id uuid,
  canonical_type fitness.canonical_activity_type,
  provider_type text,
  modality fitness.activity_modality,
  started_at timestamptz,
  ended_at timestamptz,
  source_name text,
  perceived_exertion real,
  name text,
  notes text,
  timezone text,
  start_utc_offset_minutes bigint,
  end_utc_offset_minutes bigint,
  local_time_source text,
  raw jsonb,
  source_providers text[],
  source_external_ids jsonb,
  member_activity_ids uuid[],
  absent_source_external_ids jsonb,
  inferred_recording_activity_id uuid,
  inferred_imported_activity_id uuid,
  inferred_recording_app_match text,
  confirmed_recording_activity_id uuid,
  manual_merge_canonical_type text
)
LANGUAGE sql STABLE AS $$
WITH candidate_groups AS (
  SELECT DISTINCT group_id
  FROM fitness.activity
  WHERE
    user_id = p_user_id
    AND provider_absent_at IS null
    AND deleted_at IS null
    -- Local dates can fall on either side of UTC midnight.
    AND started_at >= ((p_start_date - 1)::timestamp AT TIME ZONE 'UTC')
    AND started_at < ((p_end_date_exclusive + 1)::timestamp AT TIME ZONE 'UTC')
),

scoped_activity AS NOT MATERIALIZED (
  SELECT a.*
  FROM fitness.activity AS a
  WHERE
    p_user_id IS null
    OR (a.user_id = p_user_id AND a.group_id IN (SELECT group_id FROM candidate_groups))
),

apple_health_revisions AS (
  -- HealthKit replaces a workout by sync identifier even when its UUID and times change.
  -- Rank before lifecycle filtering so a removed latest revision cannot revive an older one.
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY user_id, TRIM(raw -> 'metadata' ->> 'HKMetadataKeySyncIdentifier')
      ORDER BY
        COALESCE(
          CASE
            WHEN (raw -> 'metadata' ->> 'HKMetadataKeySyncVersion') ~ '^[0-9]{1,19}$'
              THEN CASE
                WHEN (raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::numeric <= 9223372036854775807
                  THEN (raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::bigint
                ELSE 0
              END
          END,
          0
        ) DESC,
        created_at DESC,
        id DESC
    ) AS revision_rank
  FROM fitness.activity
  WHERE
    provider_id = 'apple_health'
    AND (p_user_id IS null OR user_id = p_user_id)
    AND NULLIF(TRIM(raw -> 'metadata' ->> 'HKMetadataKeySyncIdentifier'), '') IS NOT null
),

ranked AS (
  SELECT
    a.*,
    COALESCE(a.canonical_type = 'strength' AND (
      a.provider_id = 'strong-csv'
      OR (a.provider_id = 'apple_health' AND TRIM(a.source_name) = 'Strong')
    ), false) AS is_strong_strength,
    COALESCE(dp.priority, pp.priority, 100) AS prio,
    COALESCE(name_priority.priority, dp.priority, pp.priority, 100) AS name_prio,
    COALESCE(notes_priority.priority, dp.priority, pp.priority, 100) AS notes_prio,
    COALESCE(effort_priority.priority, dp.priority, pp.priority, 100) AS effort_prio,
    payload.complete_working_set_count,
    payload.set_count,
    payload.exercise_count
  FROM scoped_activity AS a
  LEFT JOIN fitness.provider_priority AS pp ON a.provider_id = pp.provider_id
  LEFT JOIN fitness.provider_field_priority AS name_priority
    ON a.provider_id = name_priority.provider_id AND name_priority.field_key = 'activity.name'
  LEFT JOIN fitness.provider_field_priority AS notes_priority
    ON a.provider_id = notes_priority.provider_id AND notes_priority.field_key = 'activity.notes'
  LEFT JOIN fitness.provider_field_priority AS effort_priority
    ON
      a.provider_id = effort_priority.provider_id
      AND effort_priority.field_key = 'activity.perceived_exertion'
  LEFT JOIN LATERAL (
    SELECT dp2.priority
    FROM fitness.device_priority AS dp2
    WHERE
      dp2.provider_id = a.provider_id
      AND a.source_name LIKE dp2.source_name_pattern
    ORDER BY LENGTH(dp2.source_name_pattern) DESC
    LIMIT 1
  ) AS dp ON true
  LEFT JOIN LATERAL (
    SELECT
      COUNT(*) FILTER (
        WHERE s.set_type = 'working'
        AND (
          s.weight_kg IS NOT null OR s.reps IS NOT null
          OR s.duration_seconds IS NOT null OR s.distance_meters IS NOT null
        )
      ) AS complete_working_set_count,
      COUNT(*) AS set_count,
      COUNT(DISTINCT s.exercise_id) AS exercise_count
    FROM fitness.strength_set AS s
    WHERE s.activity_id = a.id
  ) AS payload ON true
  WHERE
    a.provider_absent_at IS null
    AND a.deleted_at IS null
    AND a.id NOT IN (
      SELECT revisions.id FROM apple_health_revisions AS revisions
      WHERE revisions.revision_rank > 1
    )
),

tombstoned AS (
  SELECT
    a.id,
    a.user_id,
    a.provider_id,
    a.canonical_type,
    a.external_id,
    a.started_at,
    a.ended_at,
    a.provider_absent_at,
    COALESCE(
      NULLIF(TRIM(a.raw ->> 'sourceName'), ''),
      NULLIF(TRIM(a.source_name), '')
    ) AS subsource
  FROM scoped_activity AS a
  WHERE
    a.provider_absent_at IS NOT null
    AND a.provider_type <> 'climbing_log'
    AND a.deleted_at IS null
    AND a.external_id IS NOT null
    AND a.external_id <> ''
    AND a.id NOT IN (
      SELECT revisions.id FROM apple_health_revisions AS revisions
      WHERE revisions.revision_rank > 1
    )
),

effective_tombstoned AS (
  SELECT
    t.id,
    t.user_id,
    t.provider_id,
    t.canonical_type,
    t.external_id,
    t.started_at,
    t.ended_at,
    t.provider_absent_at,
    t.subsource
  FROM tombstoned AS t
  WHERE t.provider_id <> 'apple_health'
  UNION ALL
  SELECT
    t.id,
    t.user_id,
    t.provider_id,
    t.canonical_type,
    t.external_id,
    t.started_at,
    t.ended_at,
    t.provider_absent_at,
    t.subsource
  FROM tombstoned AS t
  INNER JOIN fitness.activity AS a ON t.id = a.id
  WHERE
    t.provider_id = 'apple_health'
    AND NOT EXISTS (
      SELECT 1
      FROM fitness.activity AS sib
      WHERE
        sib.user_id = a.user_id
        AND sib.provider_id = 'apple_health'
        AND sib.deleted_at IS null
        AND sib.id <> a.id
        AND sib.id NOT IN (
          SELECT revisions.id FROM apple_health_revisions AS revisions
          WHERE revisions.revision_rank > 1
        )
        AND COALESCE(
          NULLIF(TRIM(sib.raw -> 'metadata' ->> 'HKMetadataKeySyncIdentifier'), ''),
          'time:' || sib.started_at::text || ':' || COALESCE(sib.ended_at::text, '') || ':' || COALESCE(
            NULLIF(TRIM(sib.raw ->> 'sourceName'), ''),
            NULLIF(TRIM(sib.source_name), ''),
            ''
          )
        ) = COALESCE(
          NULLIF(TRIM(a.raw -> 'metadata' ->> 'HKMetadataKeySyncIdentifier'), ''),
          'time:' || a.started_at::text || ':' || COALESCE(a.ended_at::text, '') || ':' || COALESCE(
            NULLIF(TRIM(a.raw ->> 'sourceName'), ''),
            NULLIF(TRIM(a.source_name), ''),
            ''
          )
        )
        AND (
          sib.provider_absent_at IS null AND sib.deleted_at IS null
          OR COALESCE(
            CASE
              WHEN (sib.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion') ~ '^[0-9]{1,19}$'
                THEN CASE
                  WHEN (sib.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::numeric <= 9223372036854775807
                    THEN (sib.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::bigint
                  ELSE 0
                END
            END,
            0
          ) > COALESCE(
            CASE
              WHEN (a.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion') ~ '^[0-9]{1,19}$'
                THEN CASE
                  WHEN (a.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::numeric <= 9223372036854775807
                    THEN (a.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::bigint
                  ELSE 0
                END
            END,
            0
          )
          OR (
            COALESCE(
              CASE
                WHEN (sib.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion') ~ '^[0-9]{1,19}$'
                  THEN CASE
                    WHEN (sib.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::numeric <= 9223372036854775807
                      THEN (sib.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::bigint
                    ELSE 0
                  END
              END,
              0
            ) = COALESCE(
              CASE
                WHEN (a.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion') ~ '^[0-9]{1,19}$'
                  THEN CASE
                    WHEN (a.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::numeric <= 9223372036854775807
                      THEN (a.raw -> 'metadata' ->> 'HKMetadataKeySyncVersion')::bigint
                    ELSE 0
                  END
              END,
              0
            )
            AND sib.created_at > a.created_at
          )
        )
    )
),

final_groups AS (
  SELECT
    r.id AS activity_id,
    r.group_id
  FROM ranked AS r
  UNION ALL
  SELECT
    t.id AS activity_id,
    a.group_id
  FROM effective_tombstoned AS t
  INNER JOIN fitness.activity AS a ON t.id = a.id
),

best_per_group AS (
  SELECT DISTINCT ON (candidate.group_id)
    candidate.group_id,
    candidate.canonical_id,
    candidate.provider_id,
    candidate.user_id,
    candidate.canonical_type,
    candidate.provider_type,
    candidate.modality,
    candidate.bound_started_at,
    candidate.bound_ended_at,
    candidate.source_name,
    candidate.prio
  FROM (
    SELECT
      fg.group_id,
      r.id AS canonical_id,
      r.provider_id,
      r.user_id,
      r.canonical_type,
      r.provider_type,
      r.modality,
      r.source_name,
      r.prio,
      r.complete_working_set_count,
      r.set_count,
      r.exercise_count,
      -- Group bounds are window aggregates over every member row, computed
      -- here before DISTINCT ON picks the representative, so consumers never
      -- join a separately aggregated bounds relation back onto the winner.
      -- Climbing logs bound a group only when it has no recorded workout:
      -- non-climbing members supply both bounds, otherwise the span is the
      -- earliest to latest logged climb (zero duration for a single log).
      COALESCE(
        MIN(r.started_at) FILTER (
          WHERE r.provider_type IS DISTINCT FROM 'climbing_log'
        ) OVER (PARTITION BY fg.group_id),
        MIN(r.started_at) OVER (PARTITION BY fg.group_id)
      ) AS bound_started_at,
      CASE
        WHEN
          COUNT(*) FILTER (
            WHERE r.provider_type IS DISTINCT FROM 'climbing_log'
          ) OVER (PARTITION BY fg.group_id) = 0
          THEN MAX(r.started_at) OVER (PARTITION BY fg.group_id)
        ELSE MAX(r.ended_at) FILTER (
          WHERE r.provider_type IS DISTINCT FROM 'climbing_log'
        ) OVER (PARTITION BY fg.group_id)
      END AS bound_ended_at
    FROM final_groups AS fg
    INNER JOIN ranked AS r ON fg.activity_id = r.id
  ) AS candidate
  ORDER BY
    candidate.group_id ASC,
    (candidate.provider_type IS NOT DISTINCT FROM 'climbing_log') ASC,
    candidate.complete_working_set_count DESC,
    candidate.set_count DESC,
    candidate.exercise_count DESC,
    (candidate.canonical_type NOT IN ('cardio', 'other')) DESC,
    COALESCE(
      NULLIF(LOWER(TRIM(candidate.provider_type)), '') <> LOWER(candidate.canonical_type::text),
      false
    ) DESC,
    candidate.prio ASC,
    candidate.canonical_id ASC
),

best_context_per_group AS (
  SELECT DISTINCT ON (fg.group_id)
    fg.group_id,
    r.timezone,
    r.start_utc_offset_minutes,
    r.end_utc_offset_minutes,
    r.local_time_source
  FROM final_groups AS fg
  INNER JOIN ranked AS r ON fg.activity_id = r.id
  ORDER BY
    fg.group_id ASC,
    CASE
      WHEN r.local_time_source = 'gps_timezone' THEN 1
      WHEN r.local_time_source IN (
        'provider_timezone',
        'device_timezone',
        'user_home_timezone'
      ) THEN 2
      -- Direct source evidence outranks a configured home-zone fallback for travel.
      WHEN r.local_time_source IN ('provider_offset', 'device_offset') THEN 3
      WHEN r.local_time_source = 'home_zone_fallback' THEN 4
      WHEN r.local_time_source = 'unknown' THEN 5
      ELSE 6
    END ASC,
    r.prio ASC,
    r.id ASC
),

recording_app_candidates AS (
  SELECT
    matched.*,
    COUNT(*) OVER (PARTITION BY matched.group_id) AS pair_count
  FROM (
    SELECT
      fg.group_id,
      a.id AS recording_activity_id,
      b.id AS imported_activity_id,
      a.canonical_type AS recording_canonical_type,
      a.modality AS recording_modality,
      a.started_at AS recording_started_at,
      a.ended_at AS recording_ended_at,
      b.started_at AS imported_started_at,
      b.ended_at AS imported_ended_at,
      a.timezone AS recording_timezone,
      a.start_utc_offset_minutes AS recording_start_utc_offset_minutes,
      a.end_utc_offset_minutes AS recording_end_utc_offset_minutes,
      a.local_time_source AS recording_local_time_source,
      fitness.activity_recording_app_match(
        a.source_name, a.raw,
        b.source_name, b.name, b.raw
      ) AS recording_app_match
    FROM final_groups AS fg
    INNER JOIN ranked AS a ON fg.activity_id = a.id
    INNER JOIN final_groups AS fg_imported
      ON fg.group_id = fg_imported.group_id
    INNER JOIN ranked AS b
      ON
        fg_imported.activity_id = b.id
        AND a.id <> b.id
        AND a.user_id = b.user_id
        AND a.provider_id <> b.provider_id
        AND a.provider_type <> 'climbing_log'
        AND b.provider_type <> 'climbing_log'
        AND (
          (a.canonical_type = 'yoga' AND b.canonical_type = 'stretching')
          OR (a.canonical_type = 'stretching' AND b.canonical_type = 'yoga')
        )
        AND a.ended_at IS NOT null
        AND b.ended_at IS NOT null
        AND EXTRACT(EPOCH FROM (a.ended_at - a.started_at)) > 0
        AND EXTRACT(EPOCH FROM (a.ended_at - a.started_at))
        = EXTRACT(EPOCH FROM (b.ended_at - b.started_at))
        AND a.started_at < b.ended_at
        AND a.ended_at > b.started_at
        AND EXTRACT(EPOCH FROM (
          LEAST(a.ended_at, b.ended_at) - GREATEST(a.started_at, b.started_at)
        )) * 5
        > EXTRACT(EPOCH FROM (a.ended_at - a.started_at)) * 4
  ) AS matched
  WHERE matched.recording_app_match IS NOT null
),

-- Materialize so the recording-app matches are computed once instead of being
-- re-evaluated for every activity group that joins to this CTE.
inferred_recording_origin AS MATERIALIZED (
  SELECT
    candidates.group_id,
    candidates.recording_activity_id,
    candidates.imported_activity_id,
    candidates.recording_app_match,
    candidates.recording_canonical_type,
    candidates.recording_modality,
    candidates.recording_started_at,
    candidates.recording_ended_at,
    candidates.recording_timezone,
    candidates.recording_start_utc_offset_minutes,
    candidates.recording_end_utc_offset_minutes,
    candidates.recording_local_time_source
  FROM recording_app_candidates AS candidates
  INNER JOIN best_per_group AS bounds ON candidates.group_id = bounds.group_id
  INNER JOIN fitness.activity_group AS ag ON candidates.group_id = ag.id
  WHERE
    candidates.pair_count = 1
    -- An explicit manual merge decision owns the group span; the inferred
    -- pair must not shorten it to the recording member's bounds.
    AND ag.manual_merge_canonical_type IS null
    AND LEAST(candidates.recording_started_at, candidates.imported_started_at) = bounds.bound_started_at
    AND GREATEST(candidates.recording_ended_at, candidates.imported_ended_at) = bounds.bound_ended_at
),

confirmed_recording_origin AS (
  SELECT DISTINCT ON (ag.id)
    ag.id AS group_id,
    r.id AS recording_activity_id,
    r.canonical_type AS recording_canonical_type,
    r.modality AS recording_modality,
    r.started_at AS recording_started_at,
    r.ended_at AS recording_ended_at,
    r.timezone AS recording_timezone,
    r.start_utc_offset_minutes AS recording_start_utc_offset_minutes,
    r.end_utc_offset_minutes AS recording_end_utc_offset_minutes,
    r.local_time_source AS recording_local_time_source
  FROM fitness.activity_group AS ag
  INNER JOIN ranked AS r
    ON
      ag.confirmed_recording_activity_id = r.id
      AND ag.id = r.group_id
      AND ag.user_id = r.user_id
  WHERE
    ag.confirmed_recording_activity_id IS NOT null
    AND EXISTS (
      SELECT 1 FROM final_groups AS fg
      WHERE fg.group_id = ag.id AND fg.activity_id = ag.confirmed_recording_activity_id
    )
),

absent_source_links AS (
  SELECT
    fg.group_id,
    JSONB_AGG(
      JSONB_BUILD_OBJECT(
        'providerId', t.provider_id,
        'externalId', t.external_id,
        'memberActivityId', t.id::text,
        'providerAbsentAt', t.provider_absent_at,
        'subsource', t.subsource
      )
      ORDER BY t.provider_id, t.id
    ) AS absent_source_external_ids
  FROM final_groups AS fg
  INNER JOIN effective_tombstoned AS t ON fg.activity_id = t.id
  GROUP BY fg.group_id
),

best_effort_per_group AS (
  SELECT DISTINCT ON (fg.group_id)
    fg.group_id,
    r.id AS activity_id,
    r.perceived_exertion
  FROM final_groups AS fg
  INNER JOIN ranked AS r ON fg.activity_id = r.id
  WHERE r.perceived_exertion IS NOT null
  ORDER BY fg.group_id ASC, r.effort_prio ASC, r.id ASC
),

best_name_per_group AS (
  SELECT DISTINCT ON (fg.group_id)
    fg.group_id,
    r.name
  FROM final_groups AS fg
  INNER JOIN ranked AS r ON fg.activity_id = r.id
  WHERE
    r.name IS NOT null
    AND (NOT r.is_strong_strength OR NULLIF(TRIM(r.name), '') IS NOT null)
  ORDER BY fg.group_id ASC, r.is_strong_strength DESC, r.name_prio ASC, r.id ASC
),

best_notes_per_group AS (
  SELECT DISTINCT ON (fg.group_id)
    fg.group_id,
    r.notes
  FROM final_groups AS fg
  INNER JOIN ranked AS r ON fg.activity_id = r.id
  WHERE r.notes IS NOT null
  ORDER BY fg.group_id ASC, r.notes_prio ASC, r.id ASC
),

merged_raw AS (
  SELECT
    sub.group_id,
    JSONB_OBJECT_AGG(sub.key, sub.value) AS raw
  FROM (
    SELECT
      fg.group_id,
      raw_entry.key,
      raw_entry.value,
      ROW_NUMBER() OVER (
        PARTITION BY fg.group_id, raw_entry.key ORDER BY r.prio ASC, r.id ASC
      ) AS rn
    FROM final_groups AS fg
    INNER JOIN ranked AS r ON fg.activity_id = r.id
    LEFT JOIN best_effort_per_group AS effort ON fg.group_id = effort.group_id
    CROSS JOIN LATERAL JSONB_EACH(COALESCE(r.raw, '{}'::jsonb)) AS raw_entry (key, value)
    -- Effort evidence belongs to the source of the selected rating.
    WHERE raw_entry.key <> 'workoutEffort' OR r.id = effort.activity_id
  ) AS sub
  WHERE sub.rn = 1
  GROUP BY sub.group_id
),

group_source_providers AS (
  SELECT
    fg.group_id,
    ARRAY_AGG(DISTINCT r.provider_id ORDER BY r.provider_id) AS source_providers
  FROM final_groups AS fg
  INNER JOIN ranked AS r ON fg.activity_id = r.id
  GROUP BY fg.group_id
),

group_source_external_ids AS (
  SELECT
    fg.group_id,
    JSONB_AGG(
      JSONB_BUILD_OBJECT(
        'providerId', r.provider_id,
        'externalId', r.external_id,
        'memberActivityId', r.id::text,
        -- Preserve the per-member upstream app for grouped Apple Health rows.
        'subsource', COALESCE(
          NULLIF(TRIM(r.raw ->> 'sourceName'), ''),
          NULLIF(TRIM(r.source_name), '')
        )
      )
      ORDER BY r.provider_id, r.id
    ) AS source_external_ids
  FROM final_groups AS fg
  INNER JOIN ranked AS r ON fg.activity_id = r.id
  WHERE r.external_id IS NOT null AND r.external_id <> ''
  GROUP BY fg.group_id
),

group_member_ids AS (
  SELECT
    fg.group_id,
    ARRAY_AGG(fg.activity_id ORDER BY fg.activity_id) AS member_activity_ids
  FROM final_groups AS fg
  GROUP BY fg.group_id
),

merged AS (
  SELECT
    b.group_id AS id,
    b.canonical_id,
    b.provider_id,
    b.user_id,
    CASE
      WHEN confirmed.recording_activity_id IS NOT null THEN confirmed.recording_canonical_type
      WHEN ag.manual_merge_canonical_type IS NOT null THEN ag.manual_merge_canonical_type
      WHEN inferred.recording_activity_id IS NOT null THEN inferred.recording_canonical_type
      ELSE b.canonical_type
    END AS canonical_type,
    b.provider_type,
    CASE
      WHEN confirmed.recording_activity_id IS NOT null THEN confirmed.recording_modality
      WHEN inferred.recording_activity_id IS NOT null THEN inferred.recording_modality
      ELSE b.modality
    END AS modality,
    CASE
      WHEN confirmed.recording_activity_id IS NOT null THEN confirmed.recording_started_at
      WHEN inferred.recording_activity_id IS NOT null THEN inferred.recording_started_at
      ELSE b.bound_started_at
    END AS started_at,
    CASE
      WHEN confirmed.recording_activity_id IS NOT null THEN confirmed.recording_ended_at
      WHEN inferred.recording_activity_id IS NOT null THEN inferred.recording_ended_at
      ELSE b.bound_ended_at
    END AS ended_at,
    b.source_name,
    effort.perceived_exertion,
    best_name.name,
    best_notes.notes,
    CASE
      WHEN confirmed.recording_activity_id IS NOT null
        THEN
          CASE
            WHEN confirmed.recording_local_time_source = 'unknown' THEN null
            ELSE confirmed.recording_timezone
          END
      WHEN inferred.recording_activity_id IS NOT null
        THEN
          CASE
            WHEN inferred.recording_local_time_source = 'unknown' THEN null
            ELSE inferred.recording_timezone
          END
      WHEN context.local_time_source = 'unknown' THEN null
      ELSE context.timezone
    END AS timezone,
    CASE
      WHEN confirmed.recording_activity_id IS NOT null
        THEN confirmed.recording_start_utc_offset_minutes
      WHEN inferred.recording_activity_id IS NOT null
        THEN inferred.recording_start_utc_offset_minutes
      ELSE context.start_utc_offset_minutes
    END AS start_utc_offset_minutes,
    CASE
      WHEN confirmed.recording_activity_id IS NOT null
        THEN confirmed.recording_end_utc_offset_minutes
      WHEN inferred.recording_activity_id IS NOT null
        THEN inferred.recording_end_utc_offset_minutes
      ELSE context.end_utc_offset_minutes
    END AS end_utc_offset_minutes,
    CASE
      WHEN confirmed.recording_activity_id IS NOT null
        THEN confirmed.recording_local_time_source
      WHEN inferred.recording_activity_id IS NOT null
        THEN inferred.recording_local_time_source
      ELSE context.local_time_source
    END AS local_time_source,
    merged_raw.raw,
    group_source_providers.source_providers,
    group_source_external_ids.source_external_ids,
    group_member_ids.member_activity_ids,
    absent_source_links.absent_source_external_ids,
    inferred.recording_activity_id AS inferred_recording_activity_id,
    inferred.imported_activity_id AS inferred_imported_activity_id,
    inferred.recording_app_match AS inferred_recording_app_match,
    confirmed.recording_activity_id AS confirmed_recording_activity_id,
    ag.manual_merge_canonical_type::text AS manual_merge_canonical_type
  FROM best_per_group AS b
  INNER JOIN best_context_per_group AS context ON b.group_id = context.group_id
  LEFT JOIN best_effort_per_group AS effort ON b.group_id = effort.group_id
  LEFT JOIN best_name_per_group AS best_name ON b.group_id = best_name.group_id
  LEFT JOIN best_notes_per_group AS best_notes ON b.group_id = best_notes.group_id
  LEFT JOIN merged_raw ON b.group_id = merged_raw.group_id
  LEFT JOIN group_source_providers ON b.group_id = group_source_providers.group_id
  LEFT JOIN group_source_external_ids ON b.group_id = group_source_external_ids.group_id
  LEFT JOIN group_member_ids ON b.group_id = group_member_ids.group_id
  LEFT JOIN absent_source_links ON b.group_id = absent_source_links.group_id
  LEFT JOIN inferred_recording_origin AS inferred ON b.group_id = inferred.group_id
  LEFT JOIN confirmed_recording_origin AS confirmed ON b.group_id = confirmed.group_id
  LEFT JOIN fitness.activity_group AS ag ON b.group_id = ag.id
)

SELECT * FROM merged;
$$;

--> statement-breakpoint

CREATE OR REPLACE VIEW fitness.v_activity_group AS
SELECT
  id,
  canonical_id,
  provider_id,
  user_id,
  canonical_type,
  provider_type,
  modality,
  started_at,
  ended_at,
  source_name,
  perceived_exertion,
  name,
  notes,
  timezone,
  start_utc_offset_minutes,
  end_utc_offset_minutes,
  local_time_source,
  raw,
  source_providers,
  source_external_ids,
  member_activity_ids,
  absent_source_external_ids,
  inferred_recording_activity_id,
  inferred_imported_activity_id,
  inferred_recording_app_match,
  confirmed_recording_activity_id,
  manual_merge_canonical_type
FROM fitness.activity_groups_in_window(null, null, null);

--> statement-breakpoint

CREATE OR REPLACE VIEW fitness.v_activity AS
SELECT
  m.id,
  m.provider_id,
  m.user_id,
  COALESCE(m.confirmed_recording_activity_id, m.inferred_recording_activity_id, origin.primary_activity_id) AS primary_activity_id,
  m.canonical_type,
  m.provider_type,
  m.modality,
  m.started_at,
  m.ended_at,
  m.source_name,
  CASE
    WHEN COALESCE(m.confirmed_recording_activity_id, m.inferred_recording_activity_id, origin.primary_activity_id) IS null THEN m.name
    WHEN NULLIF(TRIM(primary_activity.name), '') IS null THEN null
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
  CASE
    WHEN COALESCE(m.confirmed_recording_activity_id, m.inferred_recording_activity_id) IS NOT null THEN primary_activity.provider_id
    ELSE origin.primary_provider_id
  END AS primary_provider_id,
  CASE
    WHEN COALESCE(m.confirmed_recording_activity_id, m.inferred_recording_activity_id) IS NOT null
      THEN COALESCE(NULLIF(TRIM(primary_activity.source_name), ''), NULLIF(TRIM(primary_activity.raw ->> 'sourceName'), ''))
    ELSE origin.primary_source_name
  END AS primary_source_name,
  CASE
    WHEN m.confirmed_recording_activity_id IS NOT null
      THEN ARRAY[m.confirmed_recording_activity_id]
    WHEN m.inferred_recording_activity_id IS NOT null
      THEN ARRAY[m.inferred_recording_activity_id]
    ELSE origin.origin_candidate_member_ids
  END AS origin_candidate_member_ids,
  CASE
    WHEN m.confirmed_recording_activity_id IS NOT null
      THEN origin.origin_evidence
    WHEN m.inferred_recording_activity_id IS NOT null
      THEN
        origin.origin_evidence || JSONB_BUILD_OBJECT(
          'upstreamMemberActivityId', m.inferred_recording_activity_id::text,
          'downstreamMemberActivityId', m.inferred_imported_activity_id::text,
          'field', 'recording_app_match',
          'value', m.inferred_recording_app_match
        )
    ELSE origin.origin_evidence
  END AS origin_evidence,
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
      AND r.provider_absent_at IS null AND r.deleted_at IS null
  ) AS origin_group
CROSS JOIN LATERAL fitness.resolve_activity_origin(origin_group.members) AS origin
LEFT JOIN fitness.activity AS primary_activity
  ON
    COALESCE(m.confirmed_recording_activity_id, m.inferred_recording_activity_id, origin.primary_activity_id) = primary_activity.id
    AND m.user_id = primary_activity.user_id
ORDER BY m.started_at DESC;
