import type { ClickHouseMigration } from "./types.ts";

export function createMigration(): ClickHouseMigration {
  return {
    id: "0124_activity_heart_rate_coverage",
    statements: [
      `CREATE TABLE IF NOT EXISTS analytics.activity_heart_rate_coverage (
        user_id UUID,
        activity_id UUID,
        member_activity_id Nullable(UUID),
        started_at Nullable(DateTime64(6, 'UTC')),
        ended_at Nullable(DateTime64(6, 'UTC')),
        status String,
        covered_seconds UInt64,
        bpm_seconds Array(Tuple(Float64, UInt64)),
        is_deleted UInt8,
        source_sensor_version UInt64,
        refresh_version UInt64,
        source_activity_version UInt64,
        source_member_version UInt64,
        sensor_provider_id Nullable(String),
        sensor_device_id Nullable(String),
        sensor_member_activity_id Nullable(UUID)
      ) ENGINE = ReplacingMergeTree(refresh_version)
      ORDER BY (user_id, activity_id)`,
    ],
  };
}
