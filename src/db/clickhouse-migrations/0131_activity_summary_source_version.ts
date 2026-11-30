import { buildActivitySummaryViewSql } from "../clickhouse-activity-summary.ts";
import { runClickHouseMigrationStatement } from "./statement-runner.ts";
import { clickHouseTableExists } from "./table-exists.ts";
import type { ClickHouseMigration } from "./types.ts";

const addSourceVersion =
  "ALTER TABLE analytics.activity_summary_rows ADD COLUMN IF NOT EXISTS activity_source_refresh_version UInt64 DEFAULT 0 AFTER climbing_seconds";
const rebuildView = buildActivitySummaryViewSql();

export function createMigration(): ClickHouseMigration {
  return {
    id: "0127_activity_summary_source_version",
    statements: [addSourceVersion, rebuildView],
    run: async (client) => {
      if (await clickHouseTableExists(client, "activity_summary_rows")) {
        await runClickHouseMigrationStatement(client, addSourceVersion);
        await runClickHouseMigrationStatement(client, rebuildView);
      }
    },
  };
}
