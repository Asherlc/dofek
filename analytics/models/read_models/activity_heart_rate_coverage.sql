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

WITH group_state AS (
    SELECT
        user_id,
        activity_id,
        refresh_version,
        member_activity_ids,
        primary_activity_id
    FROM {{ ref('deduped_activities') }} FINAL
    WHERE is_deleted = 0
),

{% if is_incremental() %}
prior_coverage AS MATERIALIZED (
    SELECT
        user_id,
        activity_id,
        member_activity_id,
        status,
        source_activity_version,
        source_member_version,
        source_sensor_version,
        refresh_version,
        is_deleted
    FROM {{ this }} FINAL
),
{% endif %}

candidate_keys AS (
    SELECT
        user_id,
        activity_id
    FROM group_state
    {% if is_incremental() %}
    UNION DISTINCT
    SELECT
        user_id,
        activity_id
    FROM prior_coverage
    WHERE is_deleted = 0
    {% endif %}
),

owned_sessions AS (
    SELECT
        user_id,
        activity_id AS member_activity_id,
        started_at,
        ended_at,
        coalesce(ended_at > started_at AND coalesce(provider_type, '') != 'climbing_log', false) AS has_valid_bounds,
        coalesce(toUInt64(toUnixTimestamp64Nano(source_synced_at)), toUInt64(0)) AS source_version
    FROM {{ ref('activity_source_records') }} FINAL
    WHERE is_deleted = 0
        AND (user_id, activity_id) IN (
            SELECT
                user_id,
                arrayJoin(member_activity_ids) AS candidate_member_id
            FROM group_state
        )
),

ranked_bounds AS (
    SELECT
        g.user_id AS user_id,
        g.activity_id AS activity_id,
        s.member_activity_id AS member_activity_id,
        s.started_at AS started_at,
        s.ended_at AS ended_at,
        s.source_version AS source_version,
        s.has_valid_bounds AS has_valid_bounds,
        if(s.member_activity_id = g.primary_activity_id, 0, 1) AS member_rank
    FROM group_state AS g
    INNER JOIN {{ ref('deduped_activity_members') }} AS m FINAL
        ON g.user_id = m.user_id AND g.activity_id = m.activity_id
        AND m.is_deleted = 0 AND has(g.member_activity_ids, m.member_activity_id)
    INNER JOIN owned_sessions AS s
        ON g.user_id = s.user_id AND m.member_activity_id = s.member_activity_id
),

bounds_state AS (
    SELECT
        user_id,
        activity_id,
        countIf(has_valid_bounds) AS bounded_members,
        minIf(member_rank, has_valid_bounds) = 0 OR uniqExactIf(tuple(started_at, ended_at), has_valid_bounds) = 1 AS has_bounds,
        argMinIf(
            tuple(member_activity_id, started_at, ended_at, source_version),
            tuple(member_rank, toString(member_activity_id)),
            has_valid_bounds
        ) AS selected
    FROM ranked_bounds
    GROUP BY user_id, activity_id
),

candidate_state AS (
    SELECT
        ck.user_id AS user_id,
        ck.activity_id AS activity_id,
        if(bs.bounded_members > 0 AND bs.has_bounds, bs.selected.1, null) AS member_activity_id,
        if(bs.bounded_members > 0 AND bs.has_bounds, bs.selected.2, null) AS started_at,
        if(bs.bounded_members > 0 AND bs.has_bounds, bs.selected.3, null) AS ended_at,
        coalesce(gs.refresh_version, toUInt64(0)) AS source_activity_version,
        if(bs.bounded_members > 0 AND bs.has_bounds, bs.selected.4, toUInt64(0)) AS source_member_version,
        coalesce(gs.member_activity_ids, CAST([], 'Array(UUID)')) AS member_activity_ids,
        toUInt8(bs.activity_id IS null) AS is_deleted,
        multiIf(
            bs.activity_id IS null, 'deleted',
            bs.bounded_members = 0, 'no_workout_bounds',
            bs.has_bounds, 'ok',
            'ambiguous_bounds'
        ) AS bounds_status
    FROM candidate_keys AS ck
    LEFT JOIN group_state AS gs ON ck.user_id = gs.user_id AND ck.activity_id = gs.activity_id
    LEFT JOIN bounds_state AS bs ON ck.user_id = bs.user_id AND ck.activity_id = bs.activity_id
),

coverage_days AS (
    SELECT
        user_id,
        activity_id,
        arrayJoin(arrayMap(
            day_offset -> addDays(toDate(assumeNotNull(started_at)), day_offset),
            range(toUInt64(dateDiff(
                'day', toDate(assumeNotNull(started_at)), toDate(assumeNotNull(ended_at))
            )) + 1)
        )) AS recorded_date
    FROM candidate_state
    WHERE bounds_status = 'ok'
),

sensor_day_versions AS (
    -- A changed source key advances this clock even when a different source
    -- wins deduplication. Include tombstones and avoid resolving sample rows.
    SELECT
        user_id,
        recorded_date,
        max(refresh_version) AS sensor_version
    FROM {{ ref('deduped_sensor') }}
    WHERE channel = 'heart_rate'
    GROUP BY user_id, channel, recorded_date
),

sensor_versions AS (
    SELECT
        days.user_id AS user_id,
        days.activity_id AS activity_id,
        max(versions.sensor_version) AS workout_sensor_version
    FROM coverage_days AS days
    LEFT JOIN sensor_day_versions AS versions
        ON days.user_id = versions.user_id AND days.recorded_date = versions.recorded_date
    GROUP BY days.user_id, days.activity_id
),

versioned_state AS (
    SELECT
        state.user_id AS user_id,
        state.activity_id AS activity_id,
        state.member_activity_id AS member_activity_id,
        state.started_at AS started_at,
        state.ended_at AS ended_at,
        state.source_activity_version AS source_activity_version,
        state.source_member_version AS source_member_version,
        state.member_activity_ids AS member_activity_ids,
        state.is_deleted AS is_deleted,
        state.bounds_status AS bounds_status,
        coalesce(versions.workout_sensor_version, toUInt64(0)) AS source_sensor_version
    FROM candidate_state AS state
    LEFT JOIN sensor_versions AS versions
        ON state.user_id = versions.user_id AND state.activity_id = versions.activity_id
),

dirty_keys AS MATERIALIZED (
    SELECT
        versioned_state.*,
        {% if is_incremental() %}
        coalesce(prior_coverage.refresh_version, versioned_state.source_activity_version) AS processing_age
        {% else %}
        versioned_state.source_activity_version AS processing_age
        {% endif %}
    FROM versioned_state
    {% if is_incremental() %}
    LEFT JOIN prior_coverage
        ON versioned_state.user_id = prior_coverage.user_id AND versioned_state.activity_id = prior_coverage.activity_id
    WHERE (
            prior_coverage.activity_id IS NOT null
            OR versioned_state.source_sensor_version > 0
            OR versioned_state.bounds_status != 'ok'
        ) AND (
            prior_coverage.activity_id IS null
            OR versioned_state.is_deleted != prior_coverage.is_deleted
            OR versioned_state.source_activity_version != prior_coverage.source_activity_version
            OR versioned_state.source_member_version != prior_coverage.source_member_version
            OR versioned_state.source_sensor_version != prior_coverage.source_sensor_version
            OR NOT isNotDistinctFrom(versioned_state.member_activity_id, prior_coverage.member_activity_id)
            OR (versioned_state.bounds_status != 'ok' AND versioned_state.bounds_status != prior_coverage.status)
        )
    {% else %}
    WHERE versioned_state.source_sensor_version > 0 OR versioned_state.bounds_status != 'ok'
    {% endif %}
    ORDER BY
        processing_age,
        versioned_state.user_id,
        versioned_state.activity_id
    LIMIT 32
),

dirty_bounds AS MATERIALIZED (
    SELECT
        user_id,
        activity_id,
        member_activity_ids,
        assumeNotNull(started_at) AS started_at,
        assumeNotNull(ended_at) AS ended_at,
        toUInt64(intDiv(dateDiff('microsecond', started_at, ended_at), 1000000)) AS expected_seconds
    FROM dirty_keys
    WHERE bounds_status = 'ok'
),

dirty_dates AS MATERIALIZED (
    SELECT
        user_id,
        activity_id,
        arrayJoin(arrayMap(
            day_offset -> addDays(toDate(started_at), day_offset),
            range(toUInt64(dateDiff('day', toDate(started_at), toDate(ended_at))) + 1)
        )) AS recorded_date
    FROM dirty_bounds
),

sensor_rows AS (
    SELECT
        d.user_id AS user_id,
        d.activity_id AS activity_id,
        d.started_at AS started_at,
        d.expected_seconds AS expected_seconds,
        s.recorded_at AS recorded_at,
        toFloat64(s.scalar) AS bpm,
        s.provider_id AS provider_id,
        nullIf(s.device_id, '') AS device_id,
        s.member_activity_id AS sensor_member_activity_id,
        s.provider_priority AS provider_priority
    FROM (
        SELECT *
        FROM {{ ref('sensor_scalar_sample') }} FINAL
        PREWHERE channel = 'heart_rate'
            AND (user_id, recorded_date) IN (
                SELECT
                    user_id,
                    recorded_date
                FROM dirty_dates
            )
    ) AS s
    INNER JOIN dirty_dates AS dd ON s.user_id = dd.user_id AND s.recorded_date = dd.recorded_date
    INNER JOIN dirty_bounds AS d ON d.user_id = dd.user_id AND d.activity_id = dd.activity_id
    WHERE s._peerdb_is_deleted = 0
        AND s.recorded_at >= d.started_at
        AND s.recorded_at < addSeconds(d.started_at, d.expected_seconds)
        AND isFinite(s.scalar)
        AND s.scalar > 0
        AND s.measurement_kind != 'estimated'
        AND (
            (s.activity_id IS NOT null AND has(d.member_activity_ids, assumeNotNull(s.activity_id)))
            OR (s.activity_id IS null AND coalesce(s.device_id, '') != '')
        )
),

stream_timestamps AS (
    -- Superseded rows are removed by FINAL. Equal copies in one stream count once.
    SELECT
        user_id,
        activity_id,
        provider_id,
        device_id,
        sensor_member_activity_id,
        expected_seconds,
        recorded_at,
        intDiv(dateDiff('microsecond', started_at, recorded_at), 1000000) AS elapsed_second,
        min(bpm) AS recorded_bpm,
        max(bpm) != min(bpm) AS has_conflict,
        min(provider_priority) AS source_priority
    FROM sensor_rows
    GROUP BY
        user_id, activity_id, provider_id, device_id, sensor_member_activity_id,
        expected_seconds, started_at, recorded_at
),

stream_seconds AS (
    SELECT
        user_id,
        activity_id,
        provider_id,
        device_id,
        sensor_member_activity_id,
        expected_seconds,
        elapsed_second,
        argMin(recorded_bpm, recorded_at) AS bpm,
        max(has_conflict) AS has_conflict,
        min(source_priority) AS source_priority
    FROM stream_timestamps
    GROUP BY
        user_id, activity_id, provider_id, device_id, sensor_member_activity_id,
        expected_seconds, elapsed_second
),

bpm_counts AS (
    SELECT
        user_id,
        activity_id,
        provider_id,
        device_id,
        sensor_member_activity_id,
        expected_seconds,
        bpm,
        count() AS covered_seconds,
        max(has_conflict) AS has_conflict,
        min(source_priority) AS source_priority
    FROM stream_seconds
    GROUP BY
        user_id, activity_id, provider_id, device_id, sensor_member_activity_id,
        expected_seconds, bpm
),

streams AS (
    SELECT
        user_id,
        activity_id,
        provider_id,
        device_id,
        sensor_member_activity_id,
        sum(covered_seconds) AS seconds,
        min(source_priority) AS priority,
        max(has_conflict) = 0 AND sum(covered_seconds) = expected_seconds AS is_complete,
        arraySort(groupArray(tuple(bpm, covered_seconds))) AS bpm_seconds
    FROM bpm_counts
    GROUP BY user_id, activity_id, provider_id, device_id, sensor_member_activity_id, expected_seconds
),

coverage AS (
    SELECT
        user_id,
        activity_id,
        countIf(is_complete) > 0 AS has_complete_stream,
        max(seconds) AS most_recorded_seconds,
        argMinIf(
            tuple(provider_id, device_id, sensor_member_activity_id, seconds, bpm_seconds),
            tuple(priority, provider_id, coalesce(device_id, ''), coalesce(toString(sensor_member_activity_id), '')),
            is_complete
        ) AS selected
    FROM streams
    GROUP BY user_id, activity_id
)

SELECT
    d.user_id AS user_id,
    d.activity_id AS activity_id,
    d.member_activity_id AS member_activity_id,
    d.started_at AS started_at,
    d.ended_at AS ended_at,
    multiIf(
        d.bounds_status != 'ok', d.bounds_status,
        c.has_complete_stream, 'complete',
        c.most_recorded_seconds > 0, 'incomplete_heart_rate',
        'no_heart_rate'
    ) AS status,
    if(c.has_complete_stream, c.selected.4, coalesce(c.most_recorded_seconds, toUInt64(0))) AS covered_seconds,
    if(c.has_complete_stream, c.selected.5, CAST([], 'Array(Tuple(Float64, UInt64))')) AS bpm_seconds,
    d.is_deleted AS is_deleted,
    d.source_sensor_version AS source_sensor_version,
    toUInt64(toUnixTimestamp64Nano(now64(9, 'UTC'))) AS refresh_version,
    d.source_activity_version AS source_activity_version,
    d.source_member_version AS source_member_version,
    if(c.has_complete_stream, c.selected.1, null) AS sensor_provider_id,
    if(c.has_complete_stream, c.selected.2, null) AS sensor_device_id,
    if(c.has_complete_stream, c.selected.3, null) AS sensor_member_activity_id
FROM dirty_keys AS d
LEFT JOIN coverage AS c ON d.user_id = c.user_id AND d.activity_id = c.activity_id
