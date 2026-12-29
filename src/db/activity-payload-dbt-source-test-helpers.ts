export function createActivityGroupTypeSql(database: string): string {
  return `CREATE TABLE ${database}.activity_group_type (
    id UUID, user_id UUID, canonical_type String, modality Nullable(String),
    confirmed_recording_activity_id Nullable(UUID), manual_merge_canonical_type Nullable(String)
  ) ENGINE = Memory`;
}

export function createActivitySourceRecordsSql(database: string): string {
  return `CREATE TABLE ${database}.activity_source_records (
    activity_id UUID,
    group_id Nullable(UUID),
    provider_id Nullable(String),
    user_id Nullable(UUID),
    external_id Nullable(String),
    canonical_type Nullable(String),
    provider_type Nullable(String),
    modality Nullable(String),
    started_at Nullable(DateTime64(6, 'UTC')),
    ended_at Nullable(DateTime64(6, 'UTC')),
    source_name Nullable(String),
    name Nullable(String),
    notes Nullable(String),
    timezone Nullable(String),
    start_utc_offset_minutes Nullable(Int16),
    end_utc_offset_minutes Nullable(Int16),
    local_time_source LowCardinality(String),
    raw Nullable(String),
    source_synced_at Nullable(DateTime64(9, 'UTC')),
    priority Nullable(Int32),
    refresh_version UInt64,
    is_deleted UInt8,
    refreshed_at DateTime64(9, 'UTC')
  ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY activity_id`;
}

export function createSourceActivitySql(database: string): string {
  return `CREATE TABLE ${database}.activity (
    id UUID,
    group_id Nullable(UUID),
    provider_id Nullable(String),
    user_id UUID,
    external_id Nullable(String),
    provider_type String,
    provider_absent_at Nullable(DateTime64(6, 'UTC')),
    raw Nullable(String),
    source_name Nullable(String),
    deleted_at Nullable(DateTime64(6, 'UTC')),
    _peerdb_is_deleted Int8,
    _peerdb_version Int64,
    created_at DateTime64(6, 'UTC') DEFAULT now64(6)
  ) ENGINE = ReplacingMergeTree(_peerdb_version) ORDER BY id`;
}

export function createSensorScalarSampleSql(database: string): string {
  return `CREATE TABLE IF NOT EXISTS ${database}.sensor_scalar_sample (
    id UUID,
    activity_id Nullable(UUID),
    member_activity_id Nullable(UUID),
    user_id UUID,
    recorded_at DateTime64(9, 'UTC'),
    recorded_date Date DEFAULT toDate(recorded_at),
    channel LowCardinality(String),
    provider_id LowCardinality(String),
    source_external_id Nullable(String),
    device_id Nullable(String),
    source_type Nullable(String),
    measurement_kind LowCardinality(String),
    scalar Float64,
    provider_priority Int32,
    _peerdb_synced_at DateTime64(9, 'UTC'),
    _peerdb_is_deleted UInt8,
    _peerdb_version Int64 DEFAULT 1
  ) ENGINE = ReplacingMergeTree(_peerdb_version)
    ORDER BY (user_id, channel, recorded_date, recorded_at, provider_id, id)`;
}

export function createProducerDedupedSensorSql(database: string): string {
  return `CREATE TABLE ${database}.deduped_sensor (
    user_id UUID,
    recorded_at DateTime64(9, 'UTC'),
    recorded_date Date,
    channel String,
    scalar Nullable(Float64),
    provider_id Nullable(String),
    member_activity_id Nullable(UUID),
    device_id Nullable(String),
    source_external_id Nullable(String),
    source_type Nullable(String),
    measurement_kind LowCardinality(String),
    source_metric_stream_id Nullable(UUID),
    source_activity_id Nullable(UUID),
    provider_priority Int32,
    refresh_version UInt64,
    is_deleted UInt8,
    refreshed_at DateTime64(9, 'UTC')
  ) ENGINE = ReplacingMergeTree(refresh_version)
    ORDER BY (user_id, channel, recorded_at)`;
}
