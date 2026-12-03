import { MOTION_SAMPLE_EVIDENCE_TABLE } from "../../metric-stream/clickhouse-table.ts";
import type { ClickHouseMigration } from "./types.ts";

export function createMigration(): ClickHouseMigration {
  return {
    id: "0133_sensor_coverage_source_day",
    statements: [
      `CREATE TABLE IF NOT EXISTS analytics.motion_sample_day_change (
  user_id UUID,
  provider_id String,
  recorded_date Date,
  changed_at SimpleAggregateFunction(max, DateTime64(9, 'UTC'))
)
ENGINE = AggregatingMergeTree
ORDER BY (user_id, provider_id, recorded_date)`,
      `CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.motion_sample_day_change_ingest
TO analytics.motion_sample_day_change
AS
SELECT
  user_id,
  provider_id,
  toDate(recorded_at) AS recorded_date,
  now64(9, 'UTC') AS changed_at
FROM ${MOTION_SAMPLE_EVIDENCE_TABLE}
GROUP BY user_id, provider_id, recorded_date`,
      `CREATE TABLE IF NOT EXISTS analytics.sensor_coverage_source_day (
  user_id UUID,
  provider_id String,
  recorded_date Date,
  sources Array(Tuple(
    device_id Nullable(String),
    channel String,
    motion_device_type String,
    generation UInt64,
    first_recorded DateTime64(6, 'UTC'),
    last_recorded DateTime64(6, 'UTC'),
    first_processed DateTime64(9, 'UTC')
  )),
  source_changed_at DateTime64(9, 'UTC'),
  refresh_version UInt64,
  refreshed_at DateTime64(9, 'UTC')
)
ENGINE = ReplacingMergeTree(refresh_version)
ORDER BY (user_id, provider_id, recorded_date)`,
    ],
  };
}
