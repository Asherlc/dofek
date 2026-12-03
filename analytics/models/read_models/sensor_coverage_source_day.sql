{% set sensor_coverage_day_batch_size = var('sensor_coverage_day_batch_size', 32) %}

{{ config(
    materialized='incremental',
    incremental_strategy='append',
    full_refresh=false,
    engine='ReplacingMergeTree(refresh_version)',
    order_by='(user_id, provider_id, recorded_date)',
    query_settings={
        'max_threads': 1,
        'join_use_nulls': 1,
        'transform_null_in': 1,
        'enable_materialized_cte': 1
    }
) }}

WITH source_changes AS (
    SELECT
        user_id,
        provider_id,
        recorded_date,
        changed_at
    FROM {{ source('analytics', 'metric_stream_day_change') }}

    UNION ALL

    SELECT
        user_id,
        provider_id,
        recorded_date,
        changed_at
    FROM {{ source('analytics', 'motion_sample_day_change') }}
),

source_days AS (
    SELECT
        user_id,
        provider_id,
        recorded_date,
        max(changed_at) AS source_changed_at
    FROM source_changes
    WHERE lower(hex(SHA256(toString(user_id)))) NOT IN (
        SELECT user_hash FROM {{ source('ingest', 'account_erasure_fence') }} FINAL
    )
    GROUP BY user_id, provider_id, recorded_date
),

dirty_days AS MATERIALIZED (
    SELECT source_days.*
    FROM source_days
    {% if is_incremental() %}
    LEFT JOIN {{ this }} AS existing FINAL
        ON existing.user_id = source_days.user_id
        AND existing.provider_id = source_days.provider_id
        AND existing.recorded_date = source_days.recorded_date
    WHERE existing.recorded_date IS NULL
        OR source_days.source_changed_at > existing.source_changed_at
    {% endif %}
    ORDER BY
        {% if is_incremental() %}
        isNotNull(existing.recorded_date) DESC,
        {% endif %}
        source_days.source_changed_at,
        source_days.recorded_date DESC,
        source_days.user_id,
        source_days.provider_id
    LIMIT {{ sensor_coverage_day_batch_size }}
),

-- Discover the missing activity-key prefix in the narrow user/channel projection.
-- Keep one key per activity/channel/day so the FINAL read can use the base sort order.
raw_day_keys AS (
    SELECT DISTINCT
        user_id,
        activity_id,
        channel,
        toDate(recorded_at) AS recorded_date
    FROM {{ source('ingest', 'metric_stream_current') }}
    WHERE (user_id, channel, toDate(recorded_at)) IN (
        SELECT
            user_id,
            selected_channel,
            recorded_date
        FROM dirty_days
        ARRAY JOIN ['heart_rate', 'accel', 'accelerometer', 'gyroscope'] AS selected_channel
    )
        AND (user_id, provider_id, toDate(recorded_at)) IN (
            SELECT
                user_id,
                provider_id,
                recorded_date
            FROM dirty_days
        )
),

samples AS (
    SELECT
        user_id,
        provider_id,
        toDate(recorded_at) AS recorded_date,
        device_id,
        channel,
        if(
            provider_id = 'apple_motion' AND channel != 'heart_rate',
            JSONExtractString(metadata, 'motionDeviceType'),
            ''
        ) AS device_type,
        generation,
        recorded_at,
        ingested_at
    FROM {{ source('ingest', 'metric_stream_current') }} FINAL
    WHERE (user_id, activity_id, channel, toDate(recorded_at)) IN (
        SELECT
            user_id,
            activity_id,
            channel,
            recorded_date
        FROM raw_day_keys
    )
        AND (user_id, provider_id, toDate(recorded_at)) IN (
            SELECT
                user_id,
                provider_id,
                recorded_date
            FROM dirty_days
        )
        AND is_deleted = 0
        AND if(channel = 'heart_rate', isFinite(scalar) AND scalar > 0, notEmpty(vector))

    UNION ALL

    SELECT
        user_id,
        provider_id,
        toDate(recorded_at) AS recorded_date,
        device_id,
        channel,
        JSONExtractString(metadata, 'motionDeviceType') AS device_type,
        generation,
        recorded_at,
        ingested_at
    FROM {{ source('ingest', 'motion_sample_evidence') }} FINAL
    WHERE (user_id, provider_id, toDate(recorded_at)) IN (
        SELECT
            user_id,
            provider_id,
            recorded_date
        FROM dirty_days
    )
        AND is_deleted = 0
),

active_generations AS (
    SELECT
        user_id,
        provider_id,
        max(generation) AS generation
    FROM {{ source('ingest', 'provider_data_generation') }}
    WHERE (user_id, provider_id) IN (
        SELECT
            user_id,
            provider_id
        FROM dirty_days
    )
    GROUP BY user_id, provider_id
),

observed_sources AS (
    SELECT
        samples.user_id AS user_id,
        samples.provider_id AS provider_id,
        samples.recorded_date AS recorded_date,
        samples.device_id AS device_id,
        samples.channel AS channel,
        if(samples.device_type IN ('whoop', 'apple_watch', 'iphone'), samples.device_type, '') AS motion_device_type,
        samples.generation AS generation,
        min(samples.recorded_at) AS first_recorded,
        max(samples.recorded_at) AS last_recorded,
        toTimeZone(min(samples.ingested_at), 'UTC') AS first_processed
    FROM samples
    LEFT JOIN active_generations USING (user_id, provider_id)
    WHERE samples.generation >= coalesce(active_generations.generation, 0)
    GROUP BY user_id, provider_id, recorded_date, device_id, channel, motion_device_type, samples.generation
),

daily_sources AS (
    SELECT
        user_id,
        provider_id,
        recorded_date,
        groupArray((
            device_id,
            channel,
            motion_device_type,
            generation,
            first_recorded,
            last_recorded,
            first_processed
        )) AS sources
    FROM observed_sources
    GROUP BY user_id, provider_id, recorded_date
)

SELECT
    dirty_days.user_id AS user_id,
    dirty_days.provider_id AS provider_id,
    dirty_days.recorded_date AS recorded_date,
    daily_sources.sources AS sources,
    dirty_days.source_changed_at AS source_changed_at,
    toUInt64(toUnixTimestamp64Nano(now64(9))) AS refresh_version,
    now64(9, 'UTC') AS refreshed_at
FROM dirty_days
LEFT JOIN daily_sources
    ON daily_sources.user_id = dirty_days.user_id
    AND daily_sources.provider_id = dirty_days.provider_id
    AND daily_sources.recorded_date = dirty_days.recorded_date
