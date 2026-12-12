-- Historical repair for 0141_inventory_provider_changes: invalidate every
-- prior (user_id, provider_id) key whose source id changed owner, including
-- ids whose only later row is a zero-user tombstone. Run explicitly after the
-- 0141 deploy migration; rerunning only re-adds the same keys.
INSERT INTO analytics.provider_change_state (user_id, provider_id, changed_at)
SELECT user_id, provider_id, now64(9) AS changed_at
FROM (
    SELECT DISTINCT user_id, provider_id
    FROM postgres_fitness.food_entry
    WHERE user_id != toUUID('00000000-0000-0000-0000-000000000000')
      AND id IN (
          SELECT id
          FROM postgres_fitness.food_entry
          GROUP BY id
          HAVING uniqExact(tuple(user_id, provider_id)) > 1
      )
    UNION DISTINCT
    SELECT DISTINCT user_id, provider_id
    FROM postgres_fitness.health_event
    WHERE user_id != toUUID('00000000-0000-0000-0000-000000000000')
      AND id IN (
          SELECT id
          FROM postgres_fitness.health_event
          GROUP BY id
          HAVING uniqExact(tuple(user_id, provider_id)) > 1
      )
    UNION DISTINCT
    SELECT DISTINCT user_id, provider_id
    FROM postgres_fitness.clinical_record
    WHERE user_id != toUUID('00000000-0000-0000-0000-000000000000')
      AND id IN (
          SELECT id
          FROM postgres_fitness.clinical_record
          GROUP BY id
          HAVING uniqExact(tuple(user_id, provider_id)) > 1
      )
) AS changed_keys;
