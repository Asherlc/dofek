-- Provider-neutral recording-app attribution for a recording/import pair.
-- Returns the normalized recording label when the import's explicit label or
-- delimited title prefix agrees and available protocol evidence does not
-- conflict; otherwise NULL. Stored raw data is only read, never rewritten.
CREATE OR REPLACE FUNCTION fitness.activity_recording_app_match(
  recording_source_name text,
  recording_raw jsonb,
  imported_source_name text,
  imported_title text,
  imported_raw jsonb
)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
WITH title AS (
  SELECT btrim(regexp_replace(lower(replace(coalesce(imported_title, ''), chr(160), ' ')), '[[:space:]]+', ' ', 'g')) AS normalized_title
), labels AS (
  SELECT
    CASE WHEN jsonb_typeof(recording_raw -> 'sourceBundle') = 'string'
      THEN NULLIF(btrim(recording_raw ->> 'sourceBundle'), '') END AS recording_bundle,
    CASE WHEN jsonb_typeof(imported_raw -> 'sourceBundle') = 'string'
      THEN NULLIF(btrim(imported_raw ->> 'sourceBundle'), '') END AS imported_bundle,
    btrim(regexp_replace(lower(replace(coalesce(recording_source_name, ''), chr(160), ' ')), '[[:space:]]+', ' ', 'g')) AS recording_column_label,
    CASE WHEN jsonb_typeof(recording_raw -> 'sourceName') = 'string'
      THEN btrim(regexp_replace(lower(replace(coalesce(recording_raw ->> 'sourceName', ''), chr(160), ' ')), '[[:space:]]+', ' ', 'g'))
      ELSE '' END AS recording_raw_label,
    btrim(regexp_replace(lower(replace(coalesce(imported_source_name, ''), chr(160), ' ')), '[[:space:]]+', ' ', 'g')) AS imported_column_label,
    CASE WHEN jsonb_typeof(imported_raw -> 'sourceName') = 'string'
      THEN btrim(regexp_replace(lower(replace(coalesce(imported_raw ->> 'sourceName', ''), chr(160), ' ')), '[[:space:]]+', ' ', 'g'))
      ELSE '' END AS imported_raw_label,
    CASE WHEN position(' - ' IN normalized_title) > 0
      THEN split_part(normalized_title, ' - ', 1)
    END AS imported_title_prefix,
    COALESCE(
      CASE WHEN jsonb_typeof(recording_raw #> '{metadata,protocolType}') = 'string'
        THEN NULLIF(btrim(recording_raw #>> '{metadata,protocolType}'), '') END,
      CASE WHEN jsonb_typeof(recording_raw -> 'protocolType') = 'string'
        THEN NULLIF(btrim(recording_raw ->> 'protocolType'), '') END
    ) AS recording_protocol_value,
    COALESCE(
      CASE WHEN jsonb_typeof(imported_raw #> '{metadata,protocolType}') = 'string'
        THEN NULLIF(btrim(imported_raw #>> '{metadata,protocolType}'), '') END,
      CASE WHEN jsonb_typeof(imported_raw -> 'protocolType') = 'string'
        THEN NULLIF(btrim(imported_raw ->> 'protocolType'), '') END
    ) AS imported_protocol_value,
    substring(normalized_title FROM ' - (.+)$') AS imported_title_suffix
  FROM title
), protocols AS (
  SELECT *,
    regexp_replace(lower(btrim(replace(coalesce(recording_protocol_value, ''), chr(160), ' '))), '[^a-z0-9]', '', 'g') AS recording_protocol_key,
    regexp_replace(lower(btrim(replace(coalesce(imported_protocol_value, ''), chr(160), ' '))), '[^a-z0-9]', '', 'g') AS imported_protocol_key
  FROM labels
), canonical AS (
  SELECT *,
    CASE
      WHEN recording_protocol_key IN ('prewod', 'activation', 'warmup', 'activationwarmup', 'preworkout') THEN 'activation'
      WHEN recording_protocol_key IN ('postwod', 'recovery', 'cooldown', 'recoverycooldown') THEN 'recovery'
      WHEN recording_protocol_key IN ('daily', 'mobility', 'dailymobility') THEN 'daily_mobility'
      WHEN recording_protocol_key <> '' THEN 'unknown:' || recording_protocol_key
    END AS recording_protocol,
    CASE
      WHEN imported_protocol_key IN ('prewod', 'activation', 'warmup', 'activationwarmup', 'preworkout') THEN 'activation'
      WHEN imported_protocol_key IN ('postwod', 'recovery', 'cooldown', 'recoverycooldown') THEN 'recovery'
      WHEN imported_protocol_key IN ('daily', 'mobility', 'dailymobility') THEN 'daily_mobility'
      WHEN imported_protocol_key <> '' THEN 'unknown:' || imported_protocol_key
    END AS imported_protocol,
    CASE
      WHEN imported_title_suffix ~ '(^|[^[:alnum:]])(activation|warm[ -]?up|prewod|pre[ -]?workout)$' THEN 'activation'
      WHEN imported_title_suffix ~ '(^|[^[:alnum:]])(recovery|cool[ -]?down|postwod)$' THEN 'recovery'
      WHEN imported_title_suffix ~ '(^|[^[:alnum:]])(mobility|daily)$' THEN 'daily_mobility'
    END AS imported_title_protocol
  FROM protocols
), evidence AS (
  SELECT *,
    CASE
      WHEN recording_column_label = '' AND recording_raw_label = '' THEN 0
      WHEN recording_column_label = '' OR recording_raw_label = '' OR recording_column_label = recording_raw_label THEN 1
      ELSE 2
    END AS recording_label_count,
    CASE WHEN recording_column_label <> '' THEN recording_column_label ELSE recording_raw_label END AS recording_label,
    CASE
      WHEN imported_column_label = '' AND imported_raw_label = '' THEN 0
      WHEN imported_column_label = '' OR imported_raw_label = '' OR imported_column_label = imported_raw_label THEN 1
      ELSE 2
    END AS imported_label_count,
    CASE WHEN imported_column_label <> '' THEN imported_column_label ELSE imported_raw_label END AS imported_label,
    COALESCE(imported_protocol, imported_title_protocol) AS effective_imported_protocol
  FROM canonical
)
SELECT CASE
  WHEN recording_bundle IS NULL THEN NULL
  WHEN imported_bundle IS NOT NULL THEN NULL
  WHEN recording_label_count <> 1 THEN NULL
  WHEN imported_label_count > 1 THEN NULL
  WHEN imported_label_count = 1 AND imported_label <> recording_label THEN NULL
  WHEN imported_label_count = 0 AND (imported_title_prefix IS NULL OR imported_title_prefix <> recording_label) THEN NULL
  WHEN recording_protocol IS NOT NULL AND effective_imported_protocol IS NOT NULL
    AND effective_imported_protocol <> recording_protocol THEN NULL
  ELSE recording_label
END
FROM evidence;
$$;
