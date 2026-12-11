import type { ClickHouseMigration } from "./types.ts";

export function createMigration(): ClickHouseMigration {
  return {
    id: "0140_daily_health_measurement",
    statements: [
      `CREATE TABLE IF NOT EXISTS analytics.daily_health_measurement (
      user_id UUID,
      measured_date Date,
      measurements Array(Tuple(
        channel String, provider_id String, source_name Nullable(String),
        measured_at DateTime64(6, 'UTC'), value_sum Float64, sample_count UInt64
      )),
      contributor_versions Array(Tuple(
        provider_id String, recorded_date Date, refresh_version UInt64
      )),
      refresh_version UInt64,
      refreshed_at DateTime64(9, 'UTC')
    ) ENGINE=ReplacingMergeTree(refresh_version)
    ORDER BY (user_id, measured_date)`,
    ],
  };
}
