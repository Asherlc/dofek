import { runClickHouseMigrationStatement } from "./statement-runner.ts";
import { clickHouseTableExists } from "./table-exists.ts";
import type { ClickHouseMigration } from "./types.ts";

const addSourceVersion =
  "ALTER TABLE analytics.activity_location_summary_rows ADD COLUMN IF NOT EXISTS activity_source_refresh_version UInt64 DEFAULT 0 AFTER centroid_lng";

export function createMigration(): ClickHouseMigration {
  return {
    id: "0125_activity_location_summary_source_version",
    statements: [addSourceVersion],
    run: async (client) => {
      if (await clickHouseTableExists(client, "activity_location_summary_rows")) {
        await runClickHouseMigrationStatement(client, addSourceVersion);
      }
    },
  };
}
