-- Reconcile catalog-derived account-erasure fences without locking tables
-- whose existing fence already matches the required definition.
CREATE OR REPLACE FUNCTION fitness.refresh_account_erasure_write_fences()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  fence record;
  common_matches boolean;
  actual_matches boolean;
BEGIN
  FOR fence IN
    WITH RECURSIVE managed AS (
      SELECT
        relation.oid,
        relation.relname AS table_name,
        namespace.nspname AS schema_name,
        fitness.account_erasure_relation_is_ownership_neutral(relation.oid) AS neutral,
        CASE
          WHEN namespace.nspname = 'fitness' AND relation.relname = 'user_profile'
            THEN 'id'
          WHEN EXISTS (
            SELECT 1
            FROM pg_attribute AS attribute
            WHERE attribute.attrelid = relation.oid
              AND attribute.attname = 'user_id'
              AND attribute.attnum > 0
              AND NOT attribute.attisdropped
          ) THEN 'user_id'
          ELSE NULL
        END AS owner_column
      FROM pg_class AS relation
      JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname IN ('fitness', 'analytics')
        AND relation.relkind IN ('r', 'p')
    ), direct_owned AS (
      SELECT oid FROM managed WHERE NOT neutral AND owner_column IS NOT NULL
    ), owned(oid) AS (
      SELECT oid FROM direct_owned
      UNION
      SELECT child.oid
      FROM owned AS parent_owner
      JOIN pg_constraint AS foreign_key
        ON foreign_key.confrelid = parent_owner.oid
        AND foreign_key.contype = 'f'
      JOIN managed AS child ON child.oid = foreign_key.conrelid
      WHERE NOT child.neutral
    ), desired AS (
      SELECT
        managed.*,
        CASE
          WHEN direct_owned.oid IS NOT NULL THEN 'account_erasure_write_fence'
          WHEN owned.oid IS NOT NULL THEN 'account_erasure_transitive_write_fence'
          ELSE NULL
        END AS desired_name
      FROM managed
      LEFT JOIN direct_owned ON direct_owned.oid = managed.oid
      LEFT JOIN owned ON owned.oid = managed.oid
    )
    SELECT
      desired.oid,
      desired.table_name,
      desired.schema_name,
      desired.owner_column,
      fence_type.trigger_name,
      fence_type.trigger_name IS NOT DISTINCT FROM desired.desired_name AS should_exist,
      actual.tgrelid IS NOT NULL AS actual_exists,
      actual.tgfoid,
      actual.tgenabled,
      actual.tgtype,
      actual.tgnargs,
      actual.tgargs,
      actual.tgqual,
      actual.tgattr,
      actual.tgconstraint,
      actual.tgisinternal
    FROM desired
    CROSS JOIN (VALUES
      ('account_erasure_write_fence'::text),
      ('account_erasure_transitive_write_fence'::text)
    ) AS fence_type(trigger_name)
    LEFT JOIN pg_trigger AS actual
      ON actual.tgrelid = desired.oid
      AND actual.tgname = fence_type.trigger_name
    ORDER BY desired.schema_name, desired.table_name, fence_type.trigger_name
  LOOP
    common_matches := fence.actual_exists
      AND fence.tgenabled = 'O'
      AND fence.tgtype = 23 -- row + BEFORE + INSERT + UPDATE
      AND fence.tgqual IS NULL
      AND cardinality(fence.tgattr) = 0
      AND fence.tgconstraint = 0
      AND NOT fence.tgisinternal;

    IF fence.trigger_name = 'account_erasure_write_fence' THEN
      actual_matches := common_matches
        AND fence.tgfoid = 'fitness.reject_account_erasure_write()'::regprocedure
        AND fence.tgnargs = 1
        AND fence.tgargs = convert_to(fence.owner_column, 'UTF8') || decode('00', 'hex');
    ELSE
      actual_matches := common_matches
        AND fence.tgfoid = 'fitness.reject_transitive_account_erasure_write()'::regprocedure
        AND fence.tgnargs = 0
        AND fence.tgargs = ''::bytea;
    END IF;

    IF (fence.should_exist AND NOT actual_matches)
      OR (NOT fence.should_exist AND fence.actual_exists) THEN
      IF fence.actual_exists THEN
        EXECUTE format('DROP TRIGGER %I ON %I.%I',
          fence.trigger_name, fence.schema_name, fence.table_name);
      END IF;
      IF fence.should_exist THEN
        IF fence.trigger_name = 'account_erasure_write_fence' THEN
          EXECUTE format(
            'CREATE TRIGGER account_erasure_write_fence
             BEFORE INSERT OR UPDATE ON %I.%I
             FOR EACH ROW EXECUTE FUNCTION fitness.reject_account_erasure_write(%L)',
            fence.schema_name, fence.table_name, fence.owner_column
          );
        ELSE
          EXECUTE format(
            'CREATE TRIGGER account_erasure_transitive_write_fence
             BEFORE INSERT OR UPDATE ON %I.%I
             FOR EACH ROW EXECUTE FUNCTION fitness.reject_transitive_account_erasure_write()',
            fence.schema_name, fence.table_name
          );
        END IF;
      END IF;
    END IF;
  END LOOP;
END;
$$;
