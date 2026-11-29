import { buildActivitySummaryViewSql } from "../clickhouse-activity-summary.ts";
import type { ClickHouseMigration } from "./types.ts";

export function createMigration(): ClickHouseMigration {
  return {
    id: "0127_activity_summary_source_version",
    statements: [
      "ALTER TABLE analytics.activity_summary_rows ADD COLUMN IF NOT EXISTS activity_source_refresh_version UInt64 DEFAULT 0 AFTER climbing_seconds",
      buildActivitySummaryViewSql(),
    ],
  };
}
