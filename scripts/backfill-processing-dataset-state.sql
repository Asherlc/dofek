-- Backfill fitness.processing_dataset_state for one inclusive operation range.
-- Run with psql -v first_id=<uuid> -v last_id=<uuid> -f backfill-processing-dataset-state.sql
-- Both psql variables are required (no defaults) and every source read is bounded by them.
WITH outputs AS (
  SELECT DISTINCT operation_id, dataset_key
  FROM fitness.processing_operation_output
  WHERE operation_id >= :'first_id'::uuid
    AND operation_id <= :'last_id'::uuid
),
latest_summaries AS (
  SELECT DISTINCT ON (event.operation_id, event.dataset_key, event.stage)
    event.operation_id,
    event.dataset_key,
    event.stage,
    event.sequence,
    event.status
  FROM fitness.processing_stage_event event
  WHERE event.operation_id >= :'first_id'::uuid
    AND event.operation_id <= :'last_id'::uuid
    AND event.dataset_key IS NOT NULL
    AND event.model_name IS NULL
    AND event.stage IN ('analytics', 'cache_refresh')
  ORDER BY event.operation_id, event.dataset_key, event.stage, event.sequence DESC NULLS LAST
),
combined AS (
  SELECT
    operation_id,
    dataset_key,
    NULL::text AS stage,
    NULL::bigint AS sequence,
    NULL::text AS status
  FROM outputs
  UNION ALL
  SELECT
    operation_id,
    dataset_key,
    stage,
    sequence,
    status
  FROM latest_summaries
),
grouped AS (
  SELECT
    operation_id,
    dataset_key,
    bool_or(stage IS NULL) AS has_output,
    max(sequence) FILTER (WHERE stage = 'analytics') AS analytics_sequence,
    max(status) FILTER (WHERE stage = 'analytics') AS analytics_status,
    max(sequence) FILTER (WHERE stage = 'cache_refresh') AS cache_sequence,
    max(status) FILTER (WHERE stage = 'cache_refresh') AS cache_status
  FROM combined
  GROUP BY operation_id, dataset_key
)
INSERT INTO fitness.processing_dataset_state AS current_state (
  operation_id, dataset_key, has_output,
  analytics_sequence, analytics_status, cache_sequence, cache_status
)
SELECT
  operation_id, dataset_key, has_output,
  analytics_sequence, analytics_status, cache_sequence, cache_status
FROM grouped
ORDER BY operation_id, dataset_key
ON CONFLICT (operation_id, dataset_key) DO UPDATE SET
  has_output = current_state.has_output OR EXCLUDED.has_output,
  analytics_sequence = greatest(current_state.analytics_sequence, EXCLUDED.analytics_sequence),
  analytics_status = CASE
    WHEN current_state.analytics_sequence IS NULL
      OR current_state.analytics_sequence < EXCLUDED.analytics_sequence
    THEN EXCLUDED.analytics_status
    ELSE current_state.analytics_status
  END,
  cache_sequence = greatest(current_state.cache_sequence, EXCLUDED.cache_sequence),
  cache_status = CASE
    WHEN current_state.cache_sequence IS NULL
      OR current_state.cache_sequence < EXCLUDED.cache_sequence
    THEN EXCLUDED.cache_status
    ELSE current_state.cache_status
  END
WHERE (NOT current_state.has_output AND EXCLUDED.has_output)
  OR (EXCLUDED.analytics_sequence IS NOT NULL
    AND (current_state.analytics_sequence IS NULL
      OR current_state.analytics_sequence < EXCLUDED.analytics_sequence))
  OR (EXCLUDED.cache_sequence IS NOT NULL
    AND (current_state.cache_sequence IS NULL
      OR current_state.cache_sequence < EXCLUDED.cache_sequence));
