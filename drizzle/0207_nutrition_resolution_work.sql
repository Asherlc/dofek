-- Bounded nutrition resolution for scoped daily reads.

CREATE OR REPLACE VIEW fitness.v_nutrition_daily_resolution AS
WITH grouped AS (
  SELECT
    user_id,
    date,
    ARRAY_AGG(DISTINCT provider_id ORDER BY provider_id) AS source_providers,
    ARRAY_AGG(DISTINCT source_key ORDER BY source_key) AS source_keys,
    COUNT(DISTINCT source_key) FILTER (WHERE effective_grain = 'itemized')::integer
      AS itemized_source_count,
    COUNT(DISTINCT source_key) FILTER (WHERE effective_grain = 'meal_aggregate')::integer
      AS meal_aggregate_source_count,
    COUNT(DISTINCT source_key) FILTER (WHERE effective_grain = 'daily_aggregate')::integer
      AS aggregate_source_count,
    COUNT(DISTINCT source_key) FILTER (WHERE effective_grain = 'ambiguous')::integer
      AS ambiguous_source_count,
    COUNT(*) FILTER (WHERE effective_grain = 'ambiguous')::integer AS ambiguous_entry_count,
    COALESCE(
      ARRAY_AGG(DISTINCT source_key ORDER BY source_key)
      FILTER (WHERE effective_grain = 'itemized'),
      ARRAY[]::text[]
    ) AS itemized_source_keys,
    COALESCE(
      ARRAY_AGG(DISTINCT source_key ORDER BY source_key)
      FILTER (WHERE effective_grain = 'meal_aggregate'),
      ARRAY[]::text[]
    ) AS meal_aggregate_source_keys,
    COALESCE(
      ARRAY_AGG(DISTINCT source_key ORDER BY source_key)
      FILTER (WHERE effective_grain = 'daily_aggregate'),
      ARRAY[]::text[]
    ) AS aggregate_source_keys,
    COALESCE(
      ARRAY_AGG(DISTINCT source_key ORDER BY source_key)
      FILTER (WHERE effective_grain = 'ambiguous'),
      ARRAY[]::text[]
    ) AS ambiguous_source_keys,
    ARRAY_AGG(DISTINCT ROW(source_key, provider_id, source_label)) AS sources
  FROM fitness.v_nutrition_entry_classification
  WHERE confirmed = TRUE
  GROUP BY user_id, date
),

decisions AS (
  SELECT
    grouped.*,
    CASE
      WHEN
        grouped.ambiguous_source_count > 0
        AND NOT (
          grouped.itemized_source_count = 0
          AND grouped.meal_aggregate_source_count = 0
          AND grouped.aggregate_source_count = 0
          AND grouped.ambiguous_source_count = 1
          AND grouped.ambiguous_entry_count = 1
        )
        THEN 'source_conflict'
      WHEN grouped.itemized_source_count > 1 THEN 'source_conflict'
      WHEN grouped.itemized_source_count = 1 THEN 'available'
      WHEN grouped.meal_aggregate_source_count > 1 THEN 'source_conflict'
      WHEN grouped.meal_aggregate_source_count = 1 THEN 'available'
      WHEN grouped.aggregate_source_count > 1 THEN 'source_conflict'
      WHEN grouped.aggregate_source_count = 1 THEN 'available'
      WHEN grouped.ambiguous_source_count = 1 AND grouped.ambiguous_entry_count = 1 THEN 'available'
      ELSE 'source_conflict'
    END AS resolution_status,
    CASE
      WHEN
        grouped.ambiguous_source_count > 0
        AND NOT (
          grouped.itemized_source_count = 0
          AND grouped.meal_aggregate_source_count = 0
          AND grouped.aggregate_source_count = 0
          AND grouped.ambiguous_source_count = 1
          AND grouped.ambiguous_entry_count = 1
        )
        THEN ARRAY[]::text[]
      WHEN grouped.itemized_source_count > 1 THEN ARRAY[]::text[]
      WHEN grouped.itemized_source_count = 1 THEN grouped.itemized_source_keys
      WHEN grouped.meal_aggregate_source_count > 1 THEN ARRAY[]::text[]
      WHEN grouped.meal_aggregate_source_count = 1 THEN grouped.meal_aggregate_source_keys
      WHEN grouped.aggregate_source_count > 1 THEN ARRAY[]::text[]
      WHEN grouped.aggregate_source_count = 1 THEN grouped.aggregate_source_keys
      WHEN grouped.ambiguous_source_count = 1 AND grouped.ambiguous_entry_count = 1
        THEN grouped.ambiguous_source_keys
      ELSE ARRAY[]::text[]
    END AS contributing_source_keys,
    CASE
      WHEN grouped.itemized_source_count = 1 AND grouped.ambiguous_source_count = 0
        THEN 'itemized'
      WHEN
        grouped.itemized_source_count = 0
        AND grouped.meal_aggregate_source_count = 1
        AND grouped.ambiguous_source_count = 0
        THEN 'meal_aggregate'
      WHEN
        grouped.itemized_source_count = 0
        AND grouped.meal_aggregate_source_count = 0
        AND grouped.aggregate_source_count = 1
        AND grouped.ambiguous_source_count = 0
        THEN 'daily_aggregate'
      WHEN
        grouped.itemized_source_count = 0
        AND grouped.meal_aggregate_source_count = 0
        AND grouped.aggregate_source_count = 0
        AND grouped.ambiguous_source_count = 1
        AND grouped.ambiguous_entry_count = 1
        THEN 'ambiguous'
    END AS contribution_grain
  FROM grouped
)

SELECT
  decisions.user_id,
  decisions.date,
  decisions.resolution_status,
  CASE
    WHEN decisions.resolution_status = 'source_conflict'
      THEN 'Totals are unavailable because nutrition sources overlap and no canonical contribution set can be determined.'
    WHEN CARDINALITY(decisions.source_keys) > CARDINALITY(decisions.contributing_source_keys)
      THEN 'Totals use the most detailed available source; overlapping less detailed sources are preserved but excluded.'
    ELSE 'Totals use the only available nutrition source.'
  END AS resolution_message,
  decisions.source_providers,
  provenance.contributing_providers,
  provenance.excluded_providers,
  provenance.source_labels,
  provenance.contributing_source_labels,
  provenance.excluded_source_labels,
  decisions.contributing_source_keys,
  decisions.contribution_grain
FROM decisions
CROSS JOIN LATERAL (
  SELECT
    COALESCE(
      ARRAY_AGG(DISTINCT provider_id ORDER BY provider_id)
      FILTER (WHERE source_key = ANY(decisions.contributing_source_keys)),
      ARRAY[]::text[]
    ) AS contributing_providers,
    COALESCE(
      ARRAY_AGG(DISTINCT provider_id ORDER BY provider_id)
      FILTER (WHERE NOT (source_key = ANY(decisions.contributing_source_keys))),
      ARRAY[]::text[]
    ) AS excluded_providers,
    ARRAY_AGG(DISTINCT source_label ORDER BY source_label) AS source_labels,
    COALESCE(
      ARRAY_AGG(DISTINCT source_label ORDER BY source_label)
      FILTER (WHERE source_key = ANY(decisions.contributing_source_keys)),
      ARRAY[]::text[]
    ) AS contributing_source_labels,
    COALESCE(
      ARRAY_AGG(DISTINCT source_label ORDER BY source_label)
      FILTER (WHERE NOT (source_key = ANY(decisions.contributing_source_keys))),
      ARRAY[]::text[]
    ) AS excluded_source_labels
  FROM UNNEST(decisions.sources) AS source (source_key text, provider_id text, source_label text)
) AS provenance;
--> statement-breakpoint

CREATE OR REPLACE VIEW fitness.v_nutrition_entry_classification AS
SELECT
  food.source_entry_id AS id,
  food.provider_id,
  food.user_id,
  food.date,
  food.nutrition_grain,
  food.meal,
  food.food_name,
  food.provider_food_id,
  food.provider_serving_id,
  food.source_name,
  food.confirmed,
  food.created_at,
  COALESCE(nutrient_counts.nutrient_count, 0) AS nutrient_count,
  COALESCE(
    food.nutrition_grain::text,
    CASE
      WHEN
        NULLIF(BTRIM(food.food_name), '') IS NOT NULL
        OR food.meal IS NOT NULL
        OR food.provider_food_id IS NOT NULL
        OR food.provider_serving_id IS NOT NULL
        THEN 'itemized'
      WHEN COALESCE(nutrient_counts.nutrient_count, 0) = 1
        THEN 'daily_aggregate'
      ELSE 'ambiguous'
    END
  ) AS effective_grain,
  CASE
    WHEN NULLIF(BTRIM(food.source_account_key), '') IS NOT NULL
      THEN food.provider_id || ':account:' || BTRIM(food.source_account_key)
    WHEN
      NULLIF(BTRIM(food.source_name), '') IS NOT NULL
      AND LOWER(BTRIM(food.source_name)) <> LOWER(provider.name)
      THEN food.provider_id || ':source-name:' || BTRIM(food.source_name)
    ELSE food.provider_id || ':provider'
  END AS source_key,
  CASE
    WHEN
      NULLIF(BTRIM(food.source_name), '') IS NOT NULL
      AND LOWER(BTRIM(food.source_name)) <> LOWER(COALESCE(provider.name, food.provider_id))
      THEN BTRIM(food.source_name) || ' (via ' || provider.name || ')'
    ELSE provider.name
  END AS source_label
FROM fitness.v_food_entry_effective AS food
INNER JOIN fitness.provider AS provider ON food.provider_id = provider.id
LEFT JOIN LATERAL (
  SELECT COUNT(*)::integer AS nutrient_count
  FROM fitness.v_food_entry_effective_nutrient AS nutrient
  WHERE
    nutrient.source_entry_id = food.source_entry_id
    AND nutrient.user_id = food.user_id
    AND nutrient.amount IS NOT NULL
) AS nutrient_counts ON TRUE
WHERE food.deleted = FALSE;
--> statement-breakpoint

CREATE OR REPLACE VIEW fitness.v_nutrition_canonical_nutrient AS
SELECT
  classification.user_id,
  classification.date,
  classification.provider_id,
  classification.id AS food_entry_id,
  classification.meal,
  nutrient.nutrient_id,
  nutrient.amount,
  classification.created_at
FROM fitness.v_nutrition_entry_classification AS classification
INNER JOIN fitness.v_nutrition_daily_resolution AS resolution
  ON
    classification.user_id = resolution.user_id
    AND classification.date = resolution.date
INNER JOIN fitness.v_food_entry_effective_nutrient AS nutrient
  ON
    classification.id = nutrient.source_entry_id
    AND classification.user_id = nutrient.user_id
WHERE
  resolution.resolution_status = 'available'
  AND classification.confirmed = TRUE
  AND classification.source_key = ANY(resolution.contributing_source_keys)
  AND classification.effective_grain = resolution.contribution_grain
  AND nutrient.amount IS NOT NULL;
