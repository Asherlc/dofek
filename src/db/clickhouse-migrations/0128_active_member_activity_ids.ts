import { runClickHouseMigrationStatement } from "./statement-runner.ts";
import { clickHouseTableExists } from "./table-exists.ts";
import type { ClickHouseMigration } from "./types.ts";

const addActiveMembers =
  "ALTER TABLE analytics.deduped_activities ADD COLUMN IF NOT EXISTS active_member_activity_ids Array(UUID) DEFAULT [] AFTER member_activity_ids";

// Historical rows keep the empty-array default until dbt republishes the
// projection. Serving hashes this field, so those rows fail closed (omitted)
// between migration and the authoritative dbt refresh. The normal deploy does
// not prebuild dbt before the reader rollout: stage the model refresh with the
// existing pre-rollout candidate image/runbook step, then enable the hash.
// Do not backfill or guess from member_activity_ids or source links, which
// retain absent provenance.
export function createMigration(): ClickHouseMigration {
  return {
    id: "0128_active_member_activity_ids",
    statements: [addActiveMembers],
    run: async (client) => {
      if (await clickHouseTableExists(client, "deduped_activities")) {
        await runClickHouseMigrationStatement(client, addActiveMembers);
      }
    },
  };
}
