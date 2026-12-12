import type { ClickHouseMigration } from "./types.ts";

const zeroUuid = "00000000-0000-0000-0000-000000000000";

const inventorySources = ["food_entry", "health_event", "clinical_record"] as const;

// https://clickhouse.com/docs/materialized-view/incremental-materialized-view
// A materialized view that self-joins postgres_fitness.<table> only sees the
// inserted block on both sides, so it cannot see the prior owner. The ordinary
// inventory_keys_<table> view reads the full raw table, so joining incoming
// rows against it exposes all prior blocks and routes only the prior keys.
// prior.id IN (SELECT id FROM postgres_fitness.<table>) limits prior rows to ids in the inserted block, bounding the join.
// The id Bloom index can skip unrelated granules for inserted ids. False
// positives cost extra reads. Existing parts remain unindexed until rewritten.
export function createMigration(): ClickHouseMigration {
  return {
    id: "0141_inventory_provider_changes",
    statements: [
      ...inventorySources.map(
        (table) =>
          `ALTER TABLE postgres_fitness.${table} ADD INDEX IF NOT EXISTS inventory_id_bloom id TYPE bloom_filter(0.001) GRANULARITY 1`,
      ),
      ...inventorySources.flatMap((table) => [
        `CREATE VIEW IF NOT EXISTS analytics.inventory_keys_${table}
AS
SELECT id, user_id, provider_id
FROM postgres_fitness.${table}`,
        `CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.provider_change_previous_${table}
TO analytics.provider_change_state
AS
SELECT
  prior.user_id AS user_id,
  prior.provider_id AS provider_id,
  max(now64(9)) AS changed_at
FROM postgres_fitness.${table} AS incoming
INNER JOIN analytics.inventory_keys_${table} AS prior
  ON incoming.id = prior.id
WHERE prior.id IN (SELECT id FROM postgres_fitness.${table})
  AND prior.user_id != toUUID('${zeroUuid}')
  AND (prior.user_id, prior.provider_id) != (incoming.user_id, incoming.provider_id)
GROUP BY prior.user_id, prior.provider_id`,
      ]),
    ],
  };
}
