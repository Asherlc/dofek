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
  CASE
    WHEN food.known_grain IS NULL THEN nutrient_counts.nutrient_count
    ELSE (
      -- Keep exact projected counts without pulling the count into grain-only reads.
      SELECT COUNT(*)::integer
      FROM fitness.v_food_entry_effective_nutrient AS nutrient
      WHERE
        nutrient.source_entry_id = food.source_entry_id
        AND nutrient.user_id = food.user_id
        AND nutrient.amount IS NOT NULL
    )
  END AS nutrient_count,
  COALESCE(
    food.known_grain,
    CASE
      WHEN nutrient_counts.nutrient_count = 1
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
FROM (
  SELECT
    entry.*,
    COALESCE(
      entry.nutrition_grain::text,
      CASE
        WHEN
          NULLIF(BTRIM(entry.food_name), '') IS NOT NULL
          OR entry.meal IS NOT NULL
          OR entry.provider_food_id IS NOT NULL
          OR entry.provider_serving_id IS NOT NULL
          THEN 'itemized'
      END
    ) AS known_grain
  FROM fitness.v_food_entry_effective AS entry
) AS food
INNER JOIN fitness.provider AS provider ON food.provider_id = provider.id
LEFT JOIN LATERAL (
  SELECT COUNT(*)::integer AS nutrient_count
  FROM fitness.v_food_entry_effective_nutrient AS nutrient
  WHERE
    nutrient.source_entry_id = food.source_entry_id
    AND nutrient.user_id = food.user_id
    AND nutrient.amount IS NOT NULL
    AND food.known_grain IS NULL
) AS nutrient_counts ON TRUE
WHERE food.deleted = FALSE;
