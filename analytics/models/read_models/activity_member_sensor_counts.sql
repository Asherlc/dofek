{{ config(
    materialized='incremental',
    incremental_strategy='append',
    full_refresh=false,
    engine='ReplacingMergeTree(refresh_version)',
    order_by='(user_id, activity_id)',
    query_settings={
        'max_threads': 1,
        'join_use_nulls': 1,
        'enable_materialized_cte': 1
    }
) }}

{% set activity_refresh_scoped = activity_refresh_scope_enabled() %}

WITH

current_members AS (
    SELECT
        assumeNotNull(source_records.user_id) AS user_id,
        source_records.activity_id AS activity_id,
        CAST(assumeNotNull(source_records.started_at), 'DateTime64(6, \'UTC\')') AS window_started_at,
        CAST(
            greatest(
                coalesce(source_records.ended_at, source_records.started_at + INTERVAL 12 HOUR),
                source_records.started_at
            ),
            'DateTime64(6, \'UTC\')'
        ) AS window_ended_at
    FROM {{ ref('activity_source_records') }} AS source_records FINAL
    WHERE source_records.is_deleted = 0
        AND coalesce(source_records.provider_type, '') != 'climbing_log'
        AND source_records.user_id IS NOT NULL
        AND source_records.started_at IS NOT NULL
        {% if activity_refresh_scoped %}
        AND source_records.user_id = toUUID('{{ var("activity_refresh_user_id") }}')
        {% endif %}
),

member_days AS (
    SELECT
        user_id,
        activity_id,
        window_started_at,
        window_ended_at,
        arrayJoin(arrayMap(
            n -> addDays(toDate(window_started_at), n),
            range(toUInt32(dateDiff('day', toDate(window_started_at), toDate(window_ended_at)) + 1))
        )) AS recorded_date
    FROM current_members
),

day_versions AS MATERIALIZED (
    SELECT
        user_id,
        channel,
        recorded_date,
        max(refresh_version) AS source_refresh_version
    FROM {{ ref('deduped_sensor') }}
    {% if activity_refresh_scoped %}
    WHERE user_id = toUUID('{{ var("activity_refresh_user_id") }}')
    {% endif %}
    GROUP BY user_id, channel, recorded_date
),

versioned_members AS MATERIALIZED (
    SELECT
        member_days.user_id AS user_id,
        member_days.activity_id AS activity_id,
        member_days.window_started_at AS window_started_at,
        member_days.window_ended_at AS window_ended_at,
        arraySort(groupArrayIf(
            CAST(
                (
                    assumeNotNull(day_versions.recorded_date),
                    assumeNotNull(day_versions.channel),
                    assumeNotNull(day_versions.source_refresh_version)
                ),
                'Tuple(recorded_date Date, channel String, source_refresh_version UInt64)'
            ),
            day_versions.source_refresh_version IS NOT NULL
        )) AS sensor_signature
    FROM member_days
    LEFT JOIN day_versions
        ON day_versions.user_id = member_days.user_id
        AND day_versions.recorded_date = member_days.recorded_date
    GROUP BY member_days.user_id, member_days.activity_id, member_days.window_started_at, member_days.window_ended_at
),

{% if is_incremental() %}
existing_counts AS MATERIALIZED (
    SELECT
        user_id,
        activity_id,
        sensor_sample_count,
        has_elevation,
        window_started_at,
        window_ended_at,
        sensor_signature,
        refresh_version,
        is_deleted
    FROM {{ this }} FINAL
    {% if activity_refresh_scoped %}
    WHERE user_id = toUUID('{{ var("activity_refresh_user_id") }}')
    {% endif %}
),
{% endif %}

changed_members AS MATERIALIZED (
    SELECT
        versioned_members.user_id AS user_id,
        versioned_members.activity_id AS activity_id,
        versioned_members.window_started_at AS window_started_at,
        versioned_members.window_ended_at AS window_ended_at,
        versioned_members.sensor_signature AS sensor_signature,
        {% if is_incremental() %}CAST(coalesce(existing_counts.refresh_version + 1, 0), 'UInt64'){% else %}CAST(0, 'UInt64'){% endif %} AS next_refresh_version
    FROM versioned_members
    {% if is_incremental() %}
    LEFT JOIN existing_counts
        ON existing_counts.user_id = versioned_members.user_id
        AND existing_counts.activity_id = versioned_members.activity_id
    WHERE existing_counts.activity_id IS NULL
        OR existing_counts.is_deleted = 1
        OR existing_counts.window_started_at != versioned_members.window_started_at
        OR existing_counts.window_ended_at != versioned_members.window_ended_at
        OR existing_counts.sensor_signature != versioned_members.sensor_signature
    {% endif %}
),

dirty_sample_counts AS MATERIALIZED (
    SELECT
        dirty.user_id AS user_id,
        dirty.activity_id AS activity_id,
        count() AS sensor_sample_count,
        countIf(samples.channel = 'altitude') > 0 AS has_elevation
    FROM {{ ref('deduped_sensor') }} AS samples FINAL
    INNER JOIN changed_members AS dirty
        ON dirty.user_id = samples.user_id
        AND samples.source_activity_id = dirty.activity_id
    WHERE samples.is_deleted = 0
        AND samples.recorded_at >= dirty.window_started_at
        AND samples.recorded_at <= dirty.window_ended_at
        AND (samples.user_id, samples.channel, samples.recorded_date) IN (
            SELECT
                user_id,
                tupleElement(day, 2) AS channel,
                tupleElement(day, 1) AS recorded_date
            FROM changed_members
            ARRAY JOIN sensor_signature AS day
        )
    GROUP BY dirty.user_id, dirty.activity_id
),

refresh_clock AS (
    SELECT
        toUInt64(toUnixTimestamp64Nano(now64(9))) AS refresh_version,
        now64(9) AS refreshed_at
)

SELECT
    changed_members.user_id AS user_id,
    changed_members.activity_id AS activity_id,
    CAST(coalesce(dirty_sample_counts.sensor_sample_count, 0), 'UInt64') AS sensor_sample_count,
    CAST(coalesce(dirty_sample_counts.has_elevation, 0), 'UInt8') AS has_elevation,
    changed_members.window_started_at AS window_started_at,
    changed_members.window_ended_at AS window_ended_at,
    changed_members.sensor_signature AS sensor_signature,
    greatest(changed_members.next_refresh_version, refresh_clock.refresh_version) AS refresh_version,
    CAST(0, 'UInt8') AS is_deleted,
    refresh_clock.refreshed_at AS refreshed_at
FROM changed_members
LEFT JOIN dirty_sample_counts
    ON dirty_sample_counts.user_id = changed_members.user_id
    AND dirty_sample_counts.activity_id = changed_members.activity_id
CROSS JOIN refresh_clock
{% if is_incremental() %}

UNION ALL

SELECT
    existing_counts.user_id AS user_id,
    existing_counts.activity_id AS activity_id,
    CAST(0, 'UInt64') AS sensor_sample_count,
    CAST(0, 'UInt8') AS has_elevation,
    existing_counts.window_started_at AS window_started_at,
    existing_counts.window_ended_at AS window_ended_at,
    CAST(existing_counts.sensor_signature, 'Array(Tuple(recorded_date Date, channel String, source_refresh_version UInt64))') AS sensor_signature,
    greatest(existing_counts.refresh_version + 1, refresh_clock.refresh_version) AS refresh_version,
    CAST(1, 'UInt8') AS is_deleted,
    refresh_clock.refreshed_at AS refreshed_at
FROM existing_counts
LEFT JOIN current_members
    ON current_members.user_id = existing_counts.user_id
    AND current_members.activity_id = existing_counts.activity_id
CROSS JOIN refresh_clock
WHERE existing_counts.is_deleted = 0
    AND current_members.activity_id IS NULL
{% endif %}
