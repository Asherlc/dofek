export function buildSensorMotionSampleTableSql(): string {
  return `CREATE TABLE IF NOT EXISTS analytics.sensor_motion_sample (
  id UUID,
  activity_id Nullable(UUID),
  member_activity_id Nullable(UUID),
  user_id UUID,
  recorded_at DateTime64(6, 'UTC'),
  recorded_date Date,
  channel LowCardinality(String),
  provider_id LowCardinality(String),
  device_id Nullable(String),
  source_external_id Nullable(String),
  source_type Nullable(String),
  metadata String,
  vector Array(Float32),
  _peerdb_synced_at DateTime64(9),
  _peerdb_is_deleted Int8,
  _peerdb_version Int64,
  refresh_version UInt64
)
ENGINE = ReplacingMergeTree(refresh_version)
ORDER BY (user_id, channel, recorded_date, recorded_at, provider_id, id)`;
}
