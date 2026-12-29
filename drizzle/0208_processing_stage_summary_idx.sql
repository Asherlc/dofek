-- Latest-summary discovery index for the append-only processing_stage_event
-- ledger. WITHOUT this index, awaiting-analytics/cache discovery resolves the
-- newest analytics/cache_refresh summary per (operation, dataset) with a sort
-- over the full ledger. The partial btree lets Postgres walk summaries in
-- (stage, operation_id, dataset_key, sequence DESC NULLS LAST) order so
-- DISTINCT ON picks the latest status without sorting.
CREATE INDEX processing_stage_event_stage_summary_idx
ON fitness.processing_stage_event USING btree (
  stage,
  operation_id,
  dataset_key,
  sequence DESC NULLS LAST,
  status
)
WHERE model_name IS NULL AND stage IN ('analytics', 'cache_refresh');
