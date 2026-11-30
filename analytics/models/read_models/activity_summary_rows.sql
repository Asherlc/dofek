{{ config(
    materialized='incremental',
    incremental_strategy='append',
    engine='ReplacingMergeTree(refresh_version)',
    order_by='(user_id, activity_id)',
    query_settings={
        'max_threads': 1,
        'join_use_nulls': 1
    }
) }}

{% set initial_lookback_days = var('initial_lookback_days', 120) %}
{% set activity_refresh_scoped = activity_refresh_scope_enabled() %}

WITH
{% if activity_refresh_scoped %}
{{ activity_refresh_scope_ctes() }}
{% endif %}
current_activity AS (
    SELECT
        activity_id,
        user_id,
        canonical_type,
        provider_type,
        modality,
        name,
        started_at,
        ended_at,
        refresh_version,
        refreshed_at
    FROM {{ ref('deduped_activities') }} FINAL
    WHERE is_deleted = 0
),

activity_members AS (
    SELECT
        activity_id,
        user_id,
        member_activity_id
    FROM {{ ref('deduped_activity_members') }} FINAL
    WHERE is_deleted = 0
),

{% if activity_refresh_scoped %}
activity_group_state AS (
    SELECT
        activity_id,
        user_id,
        member_activity_ids
    FROM {{ ref('deduped_activities') }} FINAL
),
{% endif %}

target_state AS (
    SELECT
        coalesce(
            max(refreshed_at),
            toDateTime64('1970-01-01 00:00:00', 9, 'UTC')
        ) AS last_refreshed_at,
        {% if is_incremental() %}(count() = 0){% else %}1{% endif %} AS is_empty
    FROM {% if is_incremental() %}{{ this }}{% else %}(SELECT CAST(null, 'Nullable(DateTime64(9, ''UTC''))') AS refreshed_at){% endif %}
),

existing_final_state AS MATERIALIZED (
    {% if is_incremental() %}
    SELECT
        activity_id,
        user_id,
        max(refreshed_at) AS last_refreshed_at,
        argMax(activity_source_refresh_version, refresh_version) AS published_source_version
    FROM {{ this }}
    GROUP BY activity_id, user_id
    {% else %}
    SELECT
        CAST(null, 'Nullable(UUID)') AS activity_id,
        CAST(null, 'Nullable(UUID)') AS user_id,
        CAST(null, 'Nullable(DateTime64(9, ''UTC''))') AS last_refreshed_at,
        CAST(null, 'Nullable(UInt64)') AS published_source_version
    WHERE 1 = 0
    {% endif %}
),

initial_activity_dirty_keys AS (
    SELECT
        current_activity.activity_id,
        current_activity.user_id
    FROM current_activity
    CROSS JOIN target_state
    WHERE target_state.is_empty
        AND current_activity.started_at >= now64(6, 'UTC') - INTERVAL {{ initial_lookback_days }} DAY
),

changed_raw_activity AS (
    SELECT
        activity.group_id AS activity_id,
        activity.user_id,
        activity.started_at,
        if(coalesce(activity.provider_type, '') = 'climbing_log', activity.started_at,
            coalesce(activity.ended_at, activity.started_at + INTERVAL 12 HOUR)) AS ended_at
    FROM {{ source('postgres_fitness', 'activity') }} AS activity
    CROSS JOIN target_state
    WHERE NOT target_state.is_empty
        AND activity._peerdb_synced_at > target_state.last_refreshed_at
),

activity_source_dirty_keys AS (
    SELECT DISTINCT
        current_activity.activity_id AS activity_id,
        current_activity.user_id AS user_id
    FROM changed_raw_activity
    INNER JOIN current_activity
        ON current_activity.user_id = changed_raw_activity.user_id
        AND current_activity.activity_id = changed_raw_activity.activity_id
),

component_state AS (
    SELECT
        activity_id,
        user_id,
        refreshed_at
    FROM {{ ref('activity_sensor_summary_rows') }} FINAL
    UNION ALL
    SELECT
        activity_id,
        user_id,
        refreshed_at
    FROM {{ ref('activity_step_cadence_rows') }} FINAL
    UNION ALL
    SELECT
        activity_id,
        user_id,
        refreshed_at
    FROM {{ ref('activity_location_summary_rows') }} FINAL
),

component_dirty_keys AS (
    SELECT DISTINCT
        component_state.activity_id AS activity_id,
        component_state.user_id AS user_id
    FROM component_state
    CROSS JOIN target_state
    LEFT JOIN existing_final_state
        ON existing_final_state.activity_id = component_state.activity_id
        AND existing_final_state.user_id = component_state.user_id
    WHERE NOT target_state.is_empty
        AND (
            existing_final_state.activity_id IS null
            OR component_state.refreshed_at > existing_final_state.last_refreshed_at
        )
),

dedupe_mapping_dirty_keys AS (
    SELECT DISTINCT
        current_activity.activity_id,
        current_activity.user_id
    FROM current_activity
    CROSS JOIN target_state
    WHERE NOT target_state.is_empty
        AND current_activity.refreshed_at > target_state.last_refreshed_at
),

canonical_version_dirty_keys AS (
    SELECT DISTINCT
        canonical_state.activity_id AS activity_id,
        canonical_state.user_id AS user_id
    FROM (
        SELECT
            activity_id,
            user_id,
            refresh_version
        FROM current_activity
    ) AS canonical_state
    INNER JOIN existing_final_state
        ON existing_final_state.activity_id = canonical_state.activity_id
        AND existing_final_state.user_id = canonical_state.user_id
    WHERE canonical_state.refresh_version != existing_final_state.published_source_version
),

existing_activity_keys AS (
    {% if is_incremental() %}
        SELECT
            activity_id,
            user_id
        FROM {{ this }} FINAL
        WHERE is_deleted = 0
    {% else %}
        SELECT
            CAST(null, 'Nullable(UUID)') AS activity_id,
            CAST(null, 'Nullable(UUID)') AS user_id
        WHERE 1 = 0
    {% endif %}
),

{% if activity_refresh_scoped %}
repair_scope_dirty_keys AS (
    SELECT
        activity_id,
        user_id
    FROM activity_group_state
    WHERE user_id = toUUID('{{ var("activity_refresh_user_id") }}')
        AND (
            activity_id IN {{ activity_refresh_ids() }}
            OR hasAny(member_activity_ids, {{ activity_refresh_ids() }})
        )

    UNION DISTINCT

    SELECT
        activity_id,
        user_id
    FROM existing_activity_keys
    WHERE user_id = toUUID('{{ var("activity_refresh_user_id") }}')
        AND activity_id IN {{ activity_refresh_ids() }}
),
{% endif %}

stale_activity_dirty_keys AS (
    SELECT
        existing_activity_keys.activity_id AS activity_id,
        existing_activity_keys.user_id AS user_id
    FROM existing_activity_keys
    LEFT JOIN current_activity
        ON current_activity.activity_id = existing_activity_keys.activity_id
        AND current_activity.user_id = existing_activity_keys.user_id
    WHERE current_activity.activity_id IS null
),

dirty_key_candidates AS (
    SELECT DISTINCT
        activity_id,
        user_id
    FROM (
        SELECT
            activity_id,
            user_id
        FROM initial_activity_dirty_keys
        UNION ALL
        SELECT
            activity_id,
            user_id
        FROM activity_source_dirty_keys
        UNION ALL
        SELECT
            activity_id,
            user_id
        FROM changed_raw_activity
        UNION ALL
        SELECT
            activity_id,
            user_id
        FROM component_dirty_keys
        UNION ALL
        SELECT
            activity_id,
            user_id
        FROM dedupe_mapping_dirty_keys
        UNION ALL
        SELECT
            activity_id,
            user_id
        FROM canonical_version_dirty_keys
    )
),

canonical_dirty_keys AS (
    SELECT DISTINCT
        coalesce(activity_members.activity_id, dirty_key_candidates.activity_id) AS activity_id,
        dirty_key_candidates.user_id AS user_id
    FROM dirty_key_candidates AS dirty_key_candidates
    LEFT JOIN activity_members
        ON activity_members.member_activity_id = dirty_key_candidates.activity_id
        AND activity_members.user_id = dirty_key_candidates.user_id
),

dirty_keys AS (
    SELECT DISTINCT
        activity_id,
        user_id
    FROM (
        {% if activity_refresh_scoped %}
        SELECT
            activity_id,
            user_id
        FROM repair_scope_dirty_keys
        {% else %}
        SELECT
            activity_id,
            user_id
        FROM canonical_dirty_keys
        UNION ALL
        SELECT
            activity_id,
            user_id
        FROM stale_activity_dirty_keys
        {% endif %}
    )
),

active_dirty_keys AS (
    SELECT
        assumeNotNull(activity_id) AS activity_id,
        assumeNotNull(user_id) AS user_id
    FROM dirty_keys
    WHERE activity_id IS NOT null
        AND user_id IS NOT null
),

existing_activity_summary_for_dirty_keys AS (
    {% if is_incremental() %}
        SELECT
            activity_id,
            user_id,
            canonical_type,
            provider_type,
            modality,
            name,
            started_at,
            ended_at
        FROM {{ this }}
        WHERE (user_id, activity_id) IN (
            SELECT
                user_id,
                activity_id
            FROM active_dirty_keys
        )
        ORDER BY
            user_id ASC,
            activity_id ASC,
            refresh_version DESC
        LIMIT 1 BY user_id, activity_id
    {% else %}
        SELECT
            CAST(null, 'Nullable(UUID)') AS activity_id,
            CAST(null, 'Nullable(UUID)') AS user_id,
            CAST(null, 'Nullable(String)') AS canonical_type,
            CAST(null, 'Nullable(String)') AS provider_type,
            CAST(null, 'Nullable(String)') AS modality,
            CAST(null, 'Nullable(String)') AS name,
            CAST(null, 'Nullable(DateTime64(6, ''UTC''))') AS started_at,
            CAST(null, 'Nullable(DateTime64(6, ''UTC''))') AS ended_at
        WHERE 1 = 0
    {% endif %}
),

activity_bounds AS (
    SELECT
        current_activity.activity_id AS activity_id,
        current_activity.user_id AS user_id,
        current_activity.canonical_type AS canonical_type,
        current_activity.provider_type AS provider_type,
        current_activity.modality AS modality,
        current_activity.name AS name,
        current_activity.started_at AS started_at,
        current_activity.ended_at AS ended_at,
        current_activity.refresh_version AS refresh_version,
        current_activity.refreshed_at AS canonical_refreshed_at
    FROM current_activity
    INNER JOIN active_dirty_keys
        ON active_dirty_keys.activity_id = current_activity.activity_id
        AND active_dirty_keys.user_id = current_activity.user_id
),

sensor_summary AS (
    SELECT latest.*
    FROM (
        SELECT *
        FROM {{ ref('activity_sensor_summary_rows') }}
        WHERE (user_id, activity_id) IN (
            SELECT
                user_id,
                activity_id
            FROM active_dirty_keys
        )
        ORDER BY
            user_id ASC,
            activity_id ASC,
            refresh_version DESC
        LIMIT 1 BY user_id, activity_id
    ) AS latest
    INNER JOIN activity_bounds
        ON activity_bounds.activity_id = latest.activity_id
        AND activity_bounds.user_id = latest.user_id
    WHERE latest.is_deleted = 0
        AND latest.activity_source_refresh_version = activity_bounds.refresh_version
),

location_summary AS (
    SELECT latest.*
    FROM (
        SELECT *
        FROM {{ ref('activity_location_summary_rows') }}
        WHERE (user_id, activity_id) IN (
            SELECT
                user_id,
                activity_id
            FROM active_dirty_keys
        )
        ORDER BY
            user_id ASC,
            activity_id ASC,
            refresh_version DESC
        LIMIT 1 BY user_id, activity_id
    ) AS latest
    INNER JOIN activity_bounds
        ON activity_bounds.activity_id = latest.activity_id
        AND activity_bounds.user_id = latest.user_id
    WHERE latest.is_deleted = 0
        AND latest.activity_source_refresh_version = activity_bounds.refresh_version
)

SELECT
    active_dirty_keys.activity_id AS activity_id,
    active_dirty_keys.user_id AS user_id,
    CAST(
        coalesce(activity_bounds.canonical_type, existing_activity_summary_for_dirty_keys.canonical_type),
        'Nullable(String)'
    ) AS canonical_type,
    CAST(
        coalesce(activity_bounds.provider_type, existing_activity_summary_for_dirty_keys.provider_type),
        'Nullable(String)'
    ) AS provider_type,
    CAST(
        coalesce(activity_bounds.modality, existing_activity_summary_for_dirty_keys.modality),
        'Nullable(String)'
    ) AS modality,
    CAST(
        if(
            activity_bounds.activity_id IS null,
            existing_activity_summary_for_dirty_keys.name,
            activity_bounds.name
        ),
        'Nullable(String)'
    ) AS name,
    CAST(
        coalesce(activity_bounds.started_at, existing_activity_summary_for_dirty_keys.started_at),
        'Nullable(DateTime64(6, ''UTC''))'
    ) AS started_at,
    CAST(
        if(
            activity_bounds.activity_id IS null,
            existing_activity_summary_for_dirty_keys.ended_at,
            activity_bounds.ended_at
        ),
        'Nullable(DateTime64(6, ''UTC''))'
    ) AS ended_at,
    sensor_summary.avg_hr AS avg_hr,
    sensor_summary.max_hr AS max_hr,
    sensor_summary.min_hr AS min_hr,
    sensor_summary.avg_power AS avg_power,
    sensor_summary.max_power AS max_power,
    if(activity_bounds.modality IN ('indoor', 'virtual'), null, sensor_summary.avg_speed) AS avg_speed,
    if(activity_bounds.modality IN ('indoor', 'virtual'), null, sensor_summary.max_speed) AS max_speed,
    if(isFinite(sensor_summary.avg_cadence) AND sensor_summary.avg_cadence > 0,
        sensor_summary.avg_cadence, step_cadence.avg_cadence) AS avg_cadence,
    multiIf(isFinite(sensor_summary.avg_cadence) AND sensor_summary.avg_cadence > 0, 'cadence_samples',
        step_cadence.avg_cadence IS NOT null, 'step_intervals', 'unknown') AS cadence_basis,
    if(cadence_basis = 'step_intervals', step_cadence.observed_seconds, null) AS cadence_observed_seconds,
    if(cadence_basis = 'step_intervals', round(100 * step_cadence.coverage_fraction, 1), null) AS cadence_coverage_percent,
    sensor_summary.elevation_gain_legacy AS elevation_gain_legacy,
    if(
        activity_bounds.modality IN ('indoor', 'virtual'),
        CAST(0, 'Nullable(Float64)'),
        location_summary.total_distance
    ) AS total_distance,
    location_summary.centroid_lat AS centroid_lat,
    location_summary.centroid_lng AS centroid_lng,
    sensor_summary.avg_left_balance AS avg_left_balance,
    sensor_summary.avg_left_torque_eff AS avg_left_torque_eff,
    sensor_summary.avg_right_torque_eff AS avg_right_torque_eff,
    sensor_summary.avg_left_pedal_smooth AS avg_left_pedal_smooth,
    sensor_summary.avg_right_pedal_smooth AS avg_right_pedal_smooth,
    sensor_summary.elevation_gain_m AS elevation_gain_m,
    sensor_summary.elevation_loss_m AS elevation_loss_m,
    sensor_summary.avg_stance_time AS avg_stance_time,
    sensor_summary.avg_vertical_osc AS avg_vertical_osc,
    sensor_summary.avg_ground_contact_time AS avg_ground_contact_time,
    sensor_summary.avg_stride_length AS avg_stride_length,
    sensor_summary.sample_count AS sample_count,
    sensor_summary.hr_sample_count AS hr_sample_count,
    sensor_summary.power_sample_count AS power_sample_count,
    sensor_summary.first_sample_at AS first_sample_at,
    sensor_summary.last_sample_at AS last_sample_at,
    sensor_summary.best_twenty_minute_power AS best_twenty_minute_power,
    sensor_summary.smoothed_avg_power AS smoothed_avg_power,
    sensor_summary.climbing_elevation_gain_m AS climbing_elevation_gain_m,
    sensor_summary.climbing_seconds AS climbing_seconds,
    if(
        activity_bounds.activity_id IS null,
        toUInt64(0),
        activity_bounds.refresh_version
    ) AS activity_source_refresh_version,
    toUInt64(toUnixTimestamp64Nano(now64(9))) AS refresh_version,
    if(activity_bounds.activity_id IS null, 1, 0) AS is_deleted,
    now64(9) AS refreshed_at
FROM active_dirty_keys
LEFT JOIN activity_bounds
    ON activity_bounds.activity_id = active_dirty_keys.activity_id
    AND activity_bounds.user_id = active_dirty_keys.user_id
LEFT JOIN existing_activity_summary_for_dirty_keys
    ON existing_activity_summary_for_dirty_keys.activity_id = active_dirty_keys.activity_id
    AND existing_activity_summary_for_dirty_keys.user_id = active_dirty_keys.user_id
LEFT JOIN sensor_summary
    ON sensor_summary.activity_id = active_dirty_keys.activity_id
    AND sensor_summary.user_id = active_dirty_keys.user_id
LEFT JOIN location_summary
    ON location_summary.activity_id = active_dirty_keys.activity_id
    AND location_summary.user_id = active_dirty_keys.user_id

LEFT JOIN {{ ref('activity_step_cadence_rows') }} AS step_cadence FINAL
    ON step_cadence.activity_id = active_dirty_keys.activity_id
    AND step_cadence.user_id = active_dirty_keys.user_id
    AND step_cadence.is_deleted = 0
    AND step_cadence.activity_source_refreshed_at = activity_bounds.canonical_refreshed_at
