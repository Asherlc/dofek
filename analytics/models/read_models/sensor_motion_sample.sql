{% set default_microbatch_begin = run_started_at.strftime('%Y-%m-%d') %}
{% set sensor_motion_sample_begin = var('sensor_motion_sample_begin', default_microbatch_begin) %}

{{ config(
    materialized='incremental',
    incremental_strategy='microbatch',
    unique_key='id',
    event_time='_peerdb_synced_at',
    begin=sensor_motion_sample_begin,
    batch_size='day',
    lookback=1,
    full_refresh=false,
    concurrent_batches=false,
    on_schema_change='append_new_columns',
    engine='ReplacingMergeTree(refresh_version)',
    order_by='(user_id, channel, recorded_date, recorded_at, provider_id, id)',
    query_settings={
        'max_threads': 1
    }
) }}

WITH motion_stream_versions AS (
    SELECT
        id,
        activity_id,
        user_id,
        recorded_at,
        channel,
        provider_id,
        external_id,
        device_id,
        source_type,
        vector,
        metadata,
        ingested_at,
        version,
        is_deleted
    FROM {{ source('ingest', 'metric_stream_freshness') }}
    WHERE channel IN ('imu', 'accel', 'orientation', 'accelerometer', 'gyroscope')
),

motion_stream_latest AS (
    SELECT
        motion_stream_versions.id AS id,
        argMax(
            tuple(
                motion_stream_versions.activity_id,
                motion_stream_versions.user_id,
                motion_stream_versions.recorded_at,
                motion_stream_versions.channel,
                motion_stream_versions.provider_id,
                motion_stream_versions.external_id,
                motion_stream_versions.device_id,
                motion_stream_versions.source_type,
                motion_stream_versions.vector,
                motion_stream_versions.metadata,
                motion_stream_versions.ingested_at,
                motion_stream_versions.is_deleted,
                motion_stream_versions.version
            ),
            tuple(motion_stream_versions.version, motion_stream_versions.ingested_at)
        ) AS latest
    FROM motion_stream_versions
    GROUP BY motion_stream_versions.id
)

SELECT
    motion_stream_latest.id AS id,
    tupleElement(motion_stream_latest.latest, 1) AS activity_id,
    tupleElement(motion_stream_latest.latest, 1) AS member_activity_id,
    tupleElement(motion_stream_latest.latest, 2) AS user_id,
    tupleElement(motion_stream_latest.latest, 3) AS recorded_at,
    toDate(tupleElement(motion_stream_latest.latest, 3)) AS recorded_date,
    tupleElement(motion_stream_latest.latest, 4) AS channel,
    tupleElement(motion_stream_latest.latest, 5) AS provider_id,
    tupleElement(motion_stream_latest.latest, 7) AS device_id,
    tupleElement(motion_stream_latest.latest, 6) AS source_external_id,
    tupleElement(motion_stream_latest.latest, 8) AS source_type,
    tupleElement(motion_stream_latest.latest, 10) AS metadata,
    tupleElement(motion_stream_latest.latest, 9) AS vector,
    tupleElement(motion_stream_latest.latest, 11) AS _peerdb_synced_at,
    tupleElement(motion_stream_latest.latest, 12) AS _peerdb_is_deleted,
    tupleElement(motion_stream_latest.latest, 13) AS _peerdb_version,
    toUInt64(tupleElement(motion_stream_latest.latest, 13)) AS refresh_version
FROM motion_stream_latest
