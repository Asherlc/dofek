{% set health_measurement_day_batch_size = var('health_measurement_day_batch_size', 32) %}

{{ config(
    materialized='incremental',
    incremental_strategy='append',
    full_refresh=false,
    engine='ReplacingMergeTree(refresh_version)',
    order_by='(user_id, measured_date)',
    query_settings={
        'max_threads': 1,
        'join_use_nulls': 1,
        'transform_null_in': 1,
        'enable_materialized_cte': 1
    }
) }}

WITH receipt_days AS MATERIALIZED (
    SELECT
        user_id,
        measured_date,
        provider_id,
        recorded_date,
        refresh_version
    FROM {{ ref('daily_health_sensor') }} FINAL
    ARRAY JOIN arrayDistinct(arrayMap(t -> toDate(t), samples.measured_at)) AS measured_date
),

current_contributors AS MATERIALIZED (
    SELECT
        user_id,
        measured_date,
        arraySort(groupArray(CAST(
            (provider_id, recorded_date, refresh_version),
            'Tuple(provider_id String, recorded_date Date, refresh_version UInt64)'
        ))) AS contributor_versions
    FROM receipt_days
    GROUP BY user_id, measured_date
),

{% if is_incremental() %}
existing_measurements AS MATERIALIZED (
    SELECT
        user_id,
        measured_date,
        contributor_versions
    FROM {{ this }} FINAL
),
{% endif %}

dirty_days AS MATERIALIZED (
    SELECT
        user_id,
        measured_date
    FROM (
        SELECT
            current_contributors.user_id AS user_id,
            current_contributors.measured_date AS measured_date
        FROM current_contributors
        {% if is_incremental() %}
        LEFT JOIN existing_measurements
            ON existing_measurements.user_id = current_contributors.user_id
            AND existing_measurements.measured_date = current_contributors.measured_date
        WHERE existing_measurements.measured_date IS NULL
            OR existing_measurements.contributor_versions != current_contributors.contributor_versions
        UNION ALL
        SELECT
            existing_measurements.user_id AS user_id,
            existing_measurements.measured_date AS measured_date
        FROM existing_measurements
        LEFT JOIN current_contributors
            ON current_contributors.user_id = existing_measurements.user_id
            AND current_contributors.measured_date = existing_measurements.measured_date
        WHERE current_contributors.measured_date IS NULL
            AND NOT empty(existing_measurements.contributor_versions)
        {% endif %}
    )
    ORDER BY user_id, measured_date
    LIMIT {{ health_measurement_day_batch_size }}
),

contributing_receipts AS MATERIALIZED (
    SELECT DISTINCT
        receipt_days.user_id AS user_id,
        receipt_days.provider_id AS provider_id,
        receipt_days.recorded_date AS recorded_date,
        receipt_days.refresh_version AS refresh_version
    FROM receipt_days
    INNER JOIN dirty_days
        ON dirty_days.user_id = receipt_days.user_id
        AND dirty_days.measured_date = receipt_days.measured_date
),

expanded_samples AS (
    SELECT
        user_id,
        toDate(tupleElement(sample, 'measured_at')) AS measured_date,
        tupleElement(sample, 'channel') AS channel,
        if(
            tupleElement(sample, 'channel') = 'skin_temperature',
            'whoop_ble',
            provider_id
        ) AS effective_provider,
        tupleElement(sample, 'source_name') AS source_name,
        tupleElement(sample, 'measured_at') AS measured_at,
        tupleElement(sample, 'value') AS value,
        tupleElement(sample, 'id') AS id
    FROM {{ ref('daily_health_sensor') }} FINAL
    ARRAY JOIN samples AS sample
    WHERE (user_id, provider_id, recorded_date, refresh_version) IN (
        SELECT
            user_id,
            provider_id,
            recorded_date,
            refresh_version
        FROM contributing_receipts
    )
        AND (user_id, toDate(tupleElement(sample, 'measured_at'))) IN (
            SELECT
                user_id,
                measured_date
            FROM dirty_days
        )
),

deduped_samples AS (
    SELECT
        user_id,
        measured_date,
        channel,
        effective_provider AS provider_id,
        source_name,
        measured_at,
        argMin(value, id) AS value
    FROM expanded_samples
    GROUP BY user_id, measured_date, channel, effective_provider, source_name, measured_at
),

bucketed_measurements AS (
    SELECT
        user_id,
        measured_date,
        channel,
        provider_id,
        source_name,
        CAST(
            if(
                channel = 'skin_temperature' AND measured_at <= now64(3),
                toStartOfMinute(measured_at),
                measured_at
            ),
            'DateTime64(6, \'UTC\')'
        ) AS bucket_start,
        sum(value) AS value_sum,
        count() AS sample_count
    FROM deduped_samples
    GROUP BY user_id, measured_date, channel, provider_id, source_name, bucket_start
),

daily_measurements AS (
    SELECT
        user_id,
        measured_date,
        groupArray(CAST(
            (channel, provider_id, source_name, bucket_start, value_sum, sample_count),
            'Tuple(channel String, provider_id String, source_name Nullable(String), measured_at DateTime64(6, \'UTC\'), value_sum Float64, sample_count UInt64)'
        )) AS measurements
    FROM bucketed_measurements
    GROUP BY user_id, measured_date
),

refresh_clock AS (
    SELECT
        toUInt64(toUnixTimestamp64Nano(now64(9))) AS refresh_version,
        now64(9, 'UTC') AS refreshed_at
)

SELECT
    dirty_days.user_id AS user_id,
    dirty_days.measured_date AS measured_date,
    coalesce(daily_measurements.measurements, CAST([], 'Array(Tuple(channel String, provider_id String, source_name Nullable(String), measured_at DateTime64(6, \'UTC\'), value_sum Float64, sample_count UInt64))')) AS measurements,
    coalesce(current_contributors.contributor_versions, CAST([], 'Array(Tuple(provider_id String, recorded_date Date, refresh_version UInt64))')) AS contributor_versions,
    refresh_clock.refresh_version AS refresh_version,
    refresh_clock.refreshed_at AS refreshed_at
FROM dirty_days
LEFT JOIN current_contributors
    ON current_contributors.user_id = dirty_days.user_id
    AND current_contributors.measured_date = dirty_days.measured_date
LEFT JOIN daily_measurements
    ON daily_measurements.user_id = dirty_days.user_id
    AND daily_measurements.measured_date = dirty_days.measured_date
CROSS JOIN refresh_clock
