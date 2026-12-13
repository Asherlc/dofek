-- Resolve the food-entry identity directly here instead of through
-- v_food_entry_effective: this projection needs only the entry key, owner,
-- and identity, and routing the ledger field/visibility joins through the
-- nutrient lookup made their Recursive Union repeat per owned entry.
CREATE OR REPLACE VIEW fitness.v_food_entry_effective_nutrient AS
SELECT
  effective.record_id,
  effective.source_entry_id,
  effective.user_id,
  effective.provider_id,
  candidate.nutrient_id,
  source.amount AS source_amount,
  CASE
    WHEN decision.operation = 'set' THEN decision.amount
    ELSE source.amount
  END AS amount,
  decision.operation,
  decision.target_id,
  target.change_id
FROM (
  SELECT
    entry.id AS source_entry_id,
    entry.user_id,
    entry.provider_id,
    identity.id AS record_id
  FROM fitness.food_entry AS entry
  LEFT JOIN fitness.human_record_identity AS identity
    ON
      entry.user_id = identity.user_id
      AND identity.domain = 'nutrition.food'
      AND entry.provider_id = identity.namespace
      AND CASE
        WHEN NULLIF(BTRIM(entry.external_id), '') IS NOT NULL
          THEN 'external:' || entry.external_id
        ELSE 'row:' || entry.id::text
      END = identity.source_key
) AS effective
CROSS JOIN
  LATERAL (
    SELECT nutrient.nutrient_id
    FROM fitness.food_entry_nutrient AS nutrient
    WHERE nutrient.food_entry_id = effective.source_entry_id

    UNION

    SELECT candidate_decision.nutrient_id
    FROM fitness.v_human_food_nutrient_decision AS candidate_decision
    WHERE candidate_decision.identity_id = effective.record_id
  ) AS candidate
LEFT JOIN fitness.food_entry_nutrient AS source
  ON
    effective.source_entry_id = source.food_entry_id
    AND candidate.nutrient_id = source.nutrient_id
LEFT JOIN fitness.v_human_food_nutrient_decision AS decision
  ON
    effective.user_id = decision.user_id
    AND effective.record_id = decision.identity_id
    AND candidate.nutrient_id = decision.nutrient_id
LEFT JOIN fitness.human_record_target AS target ON decision.target_id = target.id;
