{% set default_microbatch_begin = run_started_at.strftime('%Y-%m-%d') %}
{% set activity_sensor_sample_begin = var('activity_sensor_sample_begin', default_microbatch_begin) %}
{% set activity_refresh_scoped = activity_refresh_scope_enabled() %}
{% set replay_canonical_changes = model.batch and is_incremental() %}

{{ config(
    materialized='incremental',
    incremental_strategy='microbatch',
    inserts_only=true,
    unique_key=['activity_id', 'channel', 'recorded_at'],
    event_time='refreshed_at',
    begin=activity_sensor_sample_begin,
    batch_size='day',
    lookback=1,
    full_refresh=false,
    concurrent_batches=false,
    engine='ReplacingMergeTree(refresh_version)',
    order_by='(user_id, activity_id, recorded_date, channel, recorded_at)',
    settings={
        'deduplicate_merge_projection_mode': 'rebuild',
        'lightweight_mutation_projection_mode': 'rebuild'
    },
    projections=[{
        'name': 'by_activity_source_refresh_version',
        'query': "SELECT activity_id, user_id, max(refresh_version) AS source_refresh_version, maxIf(refreshed_at, channel = 'altitude') AS altitude_source_refreshed_at GROUP BY activity_id, user_id"
    }],
    query_settings={
        'max_threads': 1,
        'join_use_nulls': 1,
        'enable_materialized_cte': 1
    }
) }}

WITH
{% if activity_refresh_scoped %}
{{ activity_refresh_scope_ctes() }}
{% endif %}
activity_group_state AS (
    SELECT
        deduped.activity_id AS group_activity_id,
        deduped.user_id AS user_id,
        deduped.started_at AS started_at,
        deduped.ended_at AS ended_at,
        greatest(
            coalesce(deduped.ended_at, deduped.started_at + INTERVAL 12 HOUR),
            deduped.started_at
        ) AS effective_ended_at,
        deduped.source_synced_at AS source_synced_at,
        deduped.member_activity_ids AS member_activity_ids,
        deduped.active_member_activity_ids AS active_member_activity_ids,
        deduped.is_deleted AS is_deleted,
        coalesce(deduped.provider_type, '') = 'climbing_log' AS is_point_only,
        deduped.refreshed_at AS refreshed_at
    FROM {{ ref('deduped_activities') }} AS deduped FINAL
    WHERE 1 = 1
        {% if activity_refresh_scoped %}
        AND deduped.user_id = toUUID('{{ var("activity_refresh_user_id") }}')
        AND (
            deduped.activity_id IN {{ activity_refresh_ids() }}
            OR hasAny(deduped.member_activity_ids, {{ activity_refresh_ids() }})
        )
        {% endif %}
),

current_activity AS (
    SELECT
        activity_group_state.group_activity_id AS activity_id,
        activity_group_state.user_id,
        activity_group_state.started_at,
        activity_group_state.ended_at,
        activity_group_state.effective_ended_at,
        activity_group_state.source_synced_at,
        activity_group_state.refreshed_at AS group_refreshed_at,
        activity_group_state.member_activity_ids,
        activity_group_state.active_member_activity_ids
    FROM activity_group_state
    WHERE activity_group_state.is_deleted = 0 AND NOT activity_group_state.is_point_only
),

activity_days AS (
    SELECT
        activity_id,
        user_id,
        started_at,
        ended_at,
        effective_ended_at,
        source_synced_at,
        group_refreshed_at,
        member_activity_ids,
        active_member_activity_ids,
        arrayJoin(arrayMap(
            day_offset -> addDays(toDate(started_at), day_offset),
            range(toUInt64(dateDiff('day', started_at, effective_ended_at)) + 1)
        )) AS recorded_date
    FROM current_activity
),

sensor_batch_samples AS (
    SELECT *
    FROM {{ ref('deduped_sensor') }}
    {% if activity_refresh_scoped %}
    {% if replay_canonical_changes %}
    WHERE user_id = toUUID('{{ var("activity_refresh_user_id") }}')
        AND recorded_date IN (
            SELECT recorded_date FROM activity_days
            UNION DISTINCT
            SELECT published.recorded_date
            FROM {{ this }} AS published
            WHERE published.user_id = toUUID('{{ var("activity_refresh_user_id") }}')
                AND published.activity_id IN (SELECT group_activity_id FROM activity_group_state)
        )
    {% endif %}
    {% endif %}
    ORDER BY refresh_version DESC
    LIMIT 1 BY user_id, channel, recorded_date, recorded_at
),

{% if replay_canonical_changes %}
-- A canonical change can affect a published key without a new sensor event.
-- Replay only keys already published for groups changed during this batch.
activity_replay_keys AS MATERIALIZED (
    SELECT published.*
    FROM {{ this }} AS published FINAL
    WHERE (published.user_id, published.activity_id) IN (
        SELECT user_id, group_activity_id
        FROM activity_group_state
        WHERE refreshed_at >= toDateTime64('{{ model.batch.event_time_start.strftime("%Y-%m-%d %H:%M:%S") }}', 9, 'UTC')
            AND refreshed_at < toDateTime64('{{ model.batch.event_time_end.strftime("%Y-%m-%d %H:%M:%S") }}', 9, 'UTC')
    )
),
{% endif %}

batch_samples AS {% if replay_canonical_changes %}MATERIALIZED {% endif %}(
    SELECT
        sensor_batch_samples.*,
        CAST(NULL AS Nullable(UUID)) AS replay_activity_id
    FROM sensor_batch_samples
    {% if replay_canonical_changes %}
    UNION ALL
    SELECT source.*, toNullable(published.activity_id) AS replay_activity_id
    FROM {{ ref('deduped_sensor').render() }} AS source FINAL
    INNER JOIN activity_replay_keys AS published
        ON published.user_id = source.user_id
        AND published.channel = source.channel
        AND published.recorded_date = source.recorded_date
        AND published.recorded_at = source.recorded_at
    WHERE (source.user_id, source.channel, source.recorded_date, source.recorded_at) IN (
        SELECT user_id, channel, recorded_date, recorded_at FROM activity_replay_keys
    )
    {% endif %}
),

-- deduped_sensor keeps a single global winner per timestamp. When that winner's
-- provenance member leaves a group's active set, the group must still see the
-- next eligible candidate captured at the same timestamp. Candidates use the
-- same ranking as deduped_sensor and are resolved per group below.
batch_sample_keys AS (
    SELECT user_id, channel, recorded_date, recorded_at FROM batch_samples
),

fallback_candidate_ids AS (
    SELECT id
    FROM {{ ref('sensor_scalar_sample').render() }}
    WHERE (user_id, channel, recorded_date, recorded_at) IN (
        SELECT user_id, channel, recorded_date, recorded_at FROM batch_sample_keys
    )
),

fallback_source AS (
    SELECT current_samples.*
    FROM (
        SELECT samples.*
        FROM {{ ref('sensor_scalar_sample').render() }} AS samples
        WHERE samples.id IN (SELECT id FROM fallback_candidate_ids)
        ORDER BY _peerdb_version DESC
        LIMIT 1 BY id
    ) AS current_samples
    WHERE (current_samples.user_id, current_samples.channel,
        current_samples.recorded_date, current_samples.recorded_at) IN (
        SELECT user_id, channel, recorded_date, recorded_at FROM batch_sample_keys
    )
),

fallback_candidates AS {% if replay_canonical_changes %}MATERIALIZED {% endif %}(
    SELECT
        samples.user_id AS user_id,
        samples.recorded_date AS recorded_date,
        samples.recorded_at AS recorded_at,
        samples.channel AS channel,
        arraySort(
            candidate -> (candidate.10, candidate.2, candidate.11, candidate.8),
            groupArrayIf(
                tuple(
                    samples.scalar,
                    samples.provider_id,
                    samples.member_activity_id,
                    samples.device_id,
                    samples.source_external_id,
                    samples.source_type,
                    samples.measurement_kind,
                    samples.id,
                    samples.activity_id,
                    samples.provider_priority,
                    samples.channel = 'heart_rate' AND samples.measurement_kind = 'estimated'
                ),
                samples._peerdb_is_deleted = 0
            )
        ) AS candidates
    FROM fallback_source AS samples
    GROUP BY samples.user_id, samples.recorded_date, samples.recorded_at, samples.channel
),

resolved_samples AS (
    SELECT
        activity_days.activity_id AS activity_id,
        samples.user_id AS user_id,
        samples.recorded_at AS recorded_at,
        samples.recorded_date AS recorded_date,
        samples.channel AS channel,
        samples.scalar AS scalar,
        samples.provider_id AS provider_id,
        samples.member_activity_id AS member_activity_id,
        samples.device_id AS device_id,
        samples.source_external_id AS source_external_id,
        samples.source_type AS source_type,
        samples.source_metric_stream_id AS source_metric_stream_id,
        samples.measurement_kind AS measurement_kind,
        samples.source_activity_id AS source_activity_id,
        samples.is_deleted AS is_deleted,
        greatest(
            {% if replay_canonical_changes %}
            if(samples.replay_activity_id IS NOT null, activity_days.group_refreshed_at, samples.refreshed_at),
            {% endif %}
            samples.refreshed_at,
            activity_days.source_synced_at
        ) AS source_refreshed_at,
        samples.source_activity_id IS null
            OR has(activity_days.active_member_activity_ids, assumeNotNull(samples.source_activity_id))
            AS winner_eligible,
        arrayExists(
            candidate -> candidate.9 IS null
                OR has(activity_days.active_member_activity_ids, assumeNotNull(candidate.9)),
            fallback.candidates
        ) AS has_fallback,
        arrayFirst(
            candidate -> candidate.9 IS null
                OR has(activity_days.active_member_activity_ids, assumeNotNull(candidate.9)),
            fallback.candidates
        ) AS fallback_sample
    FROM batch_samples AS samples
    INNER JOIN activity_days
        ON activity_days.user_id = samples.user_id
        AND activity_days.recorded_date = samples.recorded_date
        AND samples.recorded_at >= activity_days.started_at
        AND samples.recorded_at <= activity_days.effective_ended_at
    LEFT JOIN fallback_candidates AS fallback
        ON fallback.user_id = samples.user_id
        AND fallback.channel = samples.channel
        AND fallback.recorded_date = samples.recorded_date
        AND fallback.recorded_at = samples.recorded_at
    WHERE samples.is_deleted = 0
        {% if replay_canonical_changes %}
        AND (
            samples.replay_activity_id = activity_days.activity_id
            OR (
                samples.replay_activity_id IS null
                AND (samples.user_id, activity_days.activity_id, samples.channel, samples.recorded_date, samples.recorded_at) NOT IN (
                    SELECT user_id, activity_id, channel, recorded_date, recorded_at FROM activity_replay_keys
                )
            )
        )
        {% endif %}
),

activity_samples AS (
    SELECT
        resolved.activity_id AS activity_id,
        resolved.user_id AS user_id,
        resolved.recorded_at AS recorded_at,
        resolved.recorded_date AS recorded_date,
        resolved.channel AS channel,
        if(
            resolved.winner_eligible,
            resolved.scalar,
            tupleElement(resolved.fallback_sample, 1)
        ) AS scalar,
        if(
            resolved.winner_eligible,
            resolved.provider_id,
            tupleElement(resolved.fallback_sample, 2)
        ) AS provider_id,
        if(
            resolved.winner_eligible,
            resolved.member_activity_id,
            tupleElement(resolved.fallback_sample, 3)
        ) AS member_activity_id,
        if(
            resolved.winner_eligible,
            resolved.device_id,
            tupleElement(resolved.fallback_sample, 4)
        ) AS device_id,
        if(
            resolved.winner_eligible,
            resolved.source_external_id,
            tupleElement(resolved.fallback_sample, 5)
        ) AS source_external_id,
        if(
            resolved.winner_eligible,
            resolved.source_type,
            tupleElement(resolved.fallback_sample, 6)
        ) AS source_type,
        if(
            resolved.winner_eligible,
            resolved.source_metric_stream_id,
            tupleElement(resolved.fallback_sample, 8)
        ) AS source_metric_stream_id,
        if(
            resolved.winner_eligible,
            resolved.measurement_kind,
            tupleElement(resolved.fallback_sample, 7)
        ) AS measurement_kind,
        resolved.is_deleted AS is_deleted,
        resolved.source_refreshed_at AS source_refreshed_at
    FROM resolved_samples AS resolved
    WHERE resolved.winner_eligible OR resolved.has_fallback
),

{% if is_incremental() %}
existing_activity_samples AS (
    SELECT
        {% if replay_canonical_changes %}
        if(
            (existing_samples.user_id, existing_samples.activity_id, existing_samples.channel,
                existing_samples.recorded_date, existing_samples.recorded_at) IN (
                SELECT user_id, activity_id, channel, recorded_date, recorded_at FROM activity_replay_keys
            ),
            toNullable(existing_samples.activity_id),
            CAST(NULL AS Nullable(UUID))
        ) AS replay_activity_id,
        {% endif %}
        existing_samples.*
    FROM {{ this }} AS existing_samples
    WHERE (existing_samples.user_id, existing_samples.channel, existing_samples.recorded_date, existing_samples.recorded_at) IN (
        SELECT
            sensor_batch_samples.user_id,
            sensor_batch_samples.channel,
            sensor_batch_samples.recorded_date,
            sensor_batch_samples.recorded_at
        FROM sensor_batch_samples
    )
        {% if replay_canonical_changes %}
        OR replay_activity_id IS NOT null
        {% endif %}
    ORDER BY existing_samples.refresh_version DESC
    LIMIT 1 BY
        existing_samples.user_id,
        existing_samples.activity_id,
        existing_samples.recorded_date,
        existing_samples.channel,
        existing_samples.recorded_at
),

stale_activity_samples AS (
    SELECT
        existing_samples.activity_id AS stale_activity_id,
        existing_samples.user_id AS stale_user_id,
        existing_samples.recorded_at AS stale_recorded_at,
        existing_samples.recorded_date AS stale_recorded_date,
        existing_samples.channel AS stale_channel,
        existing_samples.scalar AS stale_scalar,
        existing_samples.provider_id AS stale_provider_id,
        existing_samples.member_activity_id AS stale_member_activity_id,
        existing_samples.device_id AS stale_device_id,
        existing_samples.source_external_id AS stale_source_external_id,
        existing_samples.source_type AS stale_source_type,
        existing_samples.source_metric_stream_id AS stale_source_metric_stream_id,
        existing_samples.measurement_kind AS stale_measurement_kind,
        greatest(existing_samples.refreshed_at, activity_group_state.refreshed_at) AS stale_refreshed_at
    FROM existing_activity_samples AS existing_samples
    INNER ALL JOIN batch_samples AS samples
        ON samples.user_id = existing_samples.user_id
        AND samples.channel = existing_samples.channel
        AND samples.recorded_date = existing_samples.recorded_date
        AND samples.recorded_at = existing_samples.recorded_at
        {% if replay_canonical_changes %}
        AND isNotDistinctFrom(samples.replay_activity_id, existing_samples.replay_activity_id)
        {% endif %}
    INNER JOIN activity_group_state
        -- Keep both group key columns together during join planning.
        ON (activity_group_state.user_id, activity_group_state.group_activity_id)
        = (existing_samples.user_id, existing_samples.activity_id)
    LEFT JOIN fallback_candidates AS fallback
        ON fallback.user_id = existing_samples.user_id
        AND fallback.channel = existing_samples.channel
        AND fallback.recorded_date = existing_samples.recorded_date
        AND fallback.recorded_at = existing_samples.recorded_at
    WHERE existing_samples.is_deleted = 0
      AND (
          samples.is_deleted = 1
          OR activity_group_state.is_deleted = 1
          OR activity_group_state.is_point_only
          OR samples.recorded_at < activity_group_state.started_at
          OR samples.recorded_at > activity_group_state.effective_ended_at
          OR (
              samples.source_activity_id IS NOT null
              AND NOT has(
                  activity_group_state.active_member_activity_ids,
                  assumeNotNull(samples.source_activity_id)
              )
              AND NOT arrayExists(
                  candidate -> candidate.9 IS null
                      OR has(
                          activity_group_state.active_member_activity_ids,
                          assumeNotNull(candidate.9)
                      ),
                  fallback.candidates
              )
          )
      )
)
{% endif %}

SELECT
    activity_samples.activity_id,
    activity_samples.user_id,
    activity_samples.recorded_at,
    activity_samples.recorded_date,
    activity_samples.channel,
    activity_samples.scalar,
    activity_samples.provider_id,
    activity_samples.member_activity_id,
    activity_samples.device_id,
    activity_samples.source_external_id,
    activity_samples.source_type,
    activity_samples.source_metric_stream_id,
    activity_samples.measurement_kind,
    toUInt64(toUnixTimestamp64Nano(now64(9))) AS refresh_version,
    activity_samples.is_deleted,
    activity_samples.source_refreshed_at AS refreshed_at
FROM activity_samples
{% if replay_canonical_changes %}
LEFT JOIN activity_replay_keys AS published
    ON published.user_id = activity_samples.user_id
    AND published.activity_id = activity_samples.activity_id
    AND published.channel = activity_samples.channel
    AND published.recorded_date = activity_samples.recorded_date
    AND published.recorded_at = activity_samples.recorded_at
WHERE published.activity_id IS null OR NOT isNotDistinctFrom(
    tuple(
        activity_samples.scalar,
        activity_samples.provider_id,
        activity_samples.member_activity_id,
        activity_samples.device_id,
        activity_samples.source_external_id,
        activity_samples.source_type,
        activity_samples.source_metric_stream_id,
        activity_samples.measurement_kind,
        activity_samples.is_deleted,
        activity_samples.source_refreshed_at
    ),
    tuple(
        published.scalar,
        published.provider_id,
        published.member_activity_id,
        published.device_id,
        published.source_external_id,
        published.source_type,
        published.source_metric_stream_id,
        published.measurement_kind,
        published.is_deleted,
        published.refreshed_at
    )
)
{% endif %}

{% if is_incremental() %}
UNION ALL

SELECT
    stale_activity_samples.stale_activity_id AS activity_id,
    stale_activity_samples.stale_user_id AS user_id,
    stale_activity_samples.stale_recorded_at AS recorded_at,
    stale_activity_samples.stale_recorded_date AS recorded_date,
    stale_activity_samples.stale_channel AS channel,
    stale_activity_samples.stale_scalar AS scalar,
    stale_activity_samples.stale_provider_id AS provider_id,
    stale_activity_samples.stale_member_activity_id AS member_activity_id,
    stale_activity_samples.stale_device_id AS device_id,
    stale_activity_samples.stale_source_external_id AS source_external_id,
    stale_activity_samples.stale_source_type AS source_type,
    stale_activity_samples.stale_source_metric_stream_id AS source_metric_stream_id,
    stale_activity_samples.stale_measurement_kind AS measurement_kind,
    toUInt64(toUnixTimestamp64Nano(now64(9))) AS refresh_version,
    1 AS is_deleted,
    stale_activity_samples.stale_refreshed_at AS refreshed_at
FROM stale_activity_samples
{% endif %}
